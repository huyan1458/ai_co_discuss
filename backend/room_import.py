"""Import one room backup as a new, owner-controlled room on this site.

The room keeps its ID, so importing the same backup twice is skipped. Message, member, request,
session and session-request IDs are renumbered after this database's current maximum.
Imported discussions are historical, concluded sessions; active work and credentials are never
restored.
"""

import hashlib
import json
import re
import sqlite3
import uuid

from .runtime import begin_write, require_owner, token_hash
from .texts import Text, incoming_text

BACKUP_FORMAT = "ai-codiscuss-room-backup"
ROOM_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
REFERENCE = re.compile(r"#(\d+)")
OPEN_REQUESTS = ("pending", "delivering")
LIMIT_FIELDS = ("max_rounds", "max_minutes", "execution_minutes")
SESSION_TABLES = ("discussion_sessions", "discussion_conclusions", "session_requests", "task_message_sources",
                    "session_state", "session_limits", "session_round_budgets", "session_options", "session_pauses")
# Tables whose integer IDs are renumbered, with the backup table that holds their rows.
RENUMBERED = {"messages": "messages", "room_members": "room_members", "member_requests": "member_requests",
              "discussion_sessions": "discussion_sessions", "session_requests": "session_requests",
              "scheduler_decisions": "scheduler_decisions"}


def backup_tables(backup):
    """Validate the backup envelope and return its tables and the single room row."""
    if (not isinstance(backup, dict) or backup.get("format") != BACKUP_FORMAT
            or backup.get("version") != 2):
        raise ValueError(Text('不是可导入的房间备份（需要 ai-codiscuss-room-backup 第 2 版）'))
    tables = backup.get("tables")
    if not isinstance(tables, dict) or not isinstance(tables.get("rooms"), list) or len(tables["rooms"]) != 1:
        raise ValueError(Text('备份须恰好包含一个房间'))
    if any(name not in tables for name in SESSION_TABLES):
        raise ValueError(Text('第 2 版备份缺少讨论会话历史表，拒绝静默丢弃新字段'))
    for name, rows in tables.items():
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError(Text('备份表 {value1} 格式无效', value1=name))
    room = tables["rooms"][0]
    if not isinstance(room.get("id"), str) or not ROOM_ID_PATTERN.match(room["id"]):
        raise ValueError(Text('备份中的房间编号无效'))
    if any(row.get("system_kind") for row in tables.get("room_directory", [])):
        raise ValueError(Text('不能导入系统房间的备份'))
    return tables, room


def id_maps(tables, bases):
    """Number each renumbered table's rows after the target's current maximum, in backup order; files get new IDs."""
    maps = {table: {row["id"]: bases[table] + index for index, row in enumerate(tables.get(source, []), 1)}
            for table, source in RENUMBERED.items()}
    maps["attachments"] = {row["id"]: uuid.uuid4().hex for row in tables.get("attachments", [])}
    return maps


def remap_text(value, messages):
    """Point `#ID` references at the renumbered messages; other numbers stay as written."""
    return REFERENCE.sub(lambda match: f"#{messages[int(match[1])]}" if int(match[1]) in messages else match[0], value or "")


def remap_until(value, messages):
    """Map a "covers messages up to ID" mark to the last renumbered message it covered."""
    return max((new for old, new in messages.items() if old <= (value or 0)), default=0)


def room_statements(tables, room, maps, control_hash):
    """Room, directory and the importer's ownership; the room arrives unfiled."""
    messages, room_id = maps["messages"], room["id"]
    directory = (tables.get("room_directory") or [{}])[0]
    # The owner's host strategy; older backups and share packs have none or a stripped one.
    host_strategy = room.get("host_strategy")
    host_strategy = host_strategy[:4000] if isinstance(host_strategy, str) else ""
    statements = [("INSERT INTO rooms (id,title,goal,state_text,state_until,created_at,host_strategy) VALUES (?,?,?,?,?,?,?)",
                   (room_id, room["title"], remap_text(room["goal"], messages), remap_text(room.get("state_text"), messages),
                    remap_until(room.get("state_until"), messages), room["created_at"], host_strategy)),
                  ("UPDATE room_directory SET archived=? WHERE room_id=?", (int(bool(directory.get("archived"))), room_id)),
                  ("INSERT INTO room_modes (room_id,mode,control_hash) VALUES (?,'free',?)", (room_id, control_hash))]
    return statements


def member_statements(tables, room_id, maps):
    """Restore historical seats but retire web and external members whose grants are not imported."""
    statements = []
    for member in tables.get("room_members", []):
        access = member.get("access") or "manual"
        status = "removed" if member.get("status") == "removed" or access in ("online", "external") else "away"
        statements.append(("""INSERT INTO room_members (id,room_id,name,adapter,role,status,token_hash,read_until,created_at,access,session_mode)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (maps["room_members"][member["id"]], room_id, member["name"], member.get("adapter", ""),
                                                member.get("role", "member"),
                                                status,
                                                uuid.uuid4().hex * 2, remap_until(member.get("read_until"), maps["messages"]),
                                                member["created_at"], "manual" if access == "online" else access,
                                                member.get("session_mode") or "new")))
    # The owner's display labels and descriptions, by member name; older backups have neither.
    statements += [("INSERT INTO member_labels (room_id,name,label,updated_at) VALUES (?,?,?,?)",
                    (room_id, row["name"], row["label"], row["updated_at"])) for row in tables.get("member_labels", [])]
    statements += [("INSERT INTO member_descriptions (room_id,name,description,updated_at) VALUES (?,?,?,?)",
                    (room_id, row["name"], row["description"], row["updated_at"])) for row in tables.get("member_descriptions", [])]
    return statements


def history_statements(tables, room_id, maps):
    """Messages with their kinds and actual submitters."""
    messages = maps["messages"]
    statements = [("INSERT INTO messages (id,room_id,author,text,reply_to,source,submission_id,created_at) VALUES (?,?,?,?,?,?,?,?)",
                   (messages[row["id"]], room_id, row["author"], remap_text(row["text"], messages), messages.get(row.get("reply_to")),
                    row["source"], row["submission_id"], row["created_at"])) for row in tables.get("messages", [])]
    statements += [("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)",
                    (messages[row["message_id"]], row["kind"], row["submitted_by"])) for row in tables.get("message_details", [])]
    return statements


def settings_statements(tables, room, maps):
    """Topic, the limits of the next discussion, the original request, the brief and smart-scheduling decisions."""
    room_id, messages, statements = room["id"], maps["messages"], []
    for row in tables.get("topic_settings", [])[:1]:
        statements.append(("INSERT INTO topic_settings (room_id,host,background,boundaries,experts,focus) VALUES (?,?,?,?,?,?)",
                           (room_id, row["host"], remap_text(row.get("background"), messages), remap_text(row.get("boundaries"), messages),
                            row["experts"], remap_text(row.get("focus"), messages))))
    for row in tables.get("discussion_limits", [])[:1]:
        statements.append((f"UPDATE discussion_limits SET {','.join(f'{field}=?' for field in LIMIT_FIELDS)} WHERE room_id=?",
                           (*(row.get(field, 0) for field in LIMIT_FIELDS), room_id)))
    for row in tables.get("room_user_requests", [])[:1]:
        statements.append(("INSERT INTO room_user_requests (room_id,text) VALUES (?,?)", (room_id, remap_text(row["text"], messages))))
    for row in tables.get("room_briefs", [])[:1]:
        statements.append(("INSERT INTO room_briefs (room_id,text,until,updated_at) VALUES (?,?,?,?)",
                           (room_id, remap_text(row["text"], messages), remap_until(row["until"], messages), row["updated_at"])))
    for row in tables.get("scheduler_decisions", []):
        statements.append(("""INSERT INTO scheduler_decisions (id,room_id,after_message_id,kind,label,confidence,applied,provider,created_at)
                       VALUES (?,?,?,?,?,?,?,?,?)""", (maps["scheduler_decisions"][row["id"]], room_id, messages.get(row["after_message_id"], 0), row["kind"], row["label"],
                                                     row.get("confidence"), row["applied"], row["provider"], row["created_at"])))
        if row.get("feedback"):
            statements.append(("""INSERT INTO scheduler_feedback (decision_id,rating,should_be,note,created_at) VALUES (?,?,?,?,?)""",
                               (maps["scheduler_decisions"][row["id"]], row["feedback"], row.get("should_be", ""), row.get("note", ""), row["created_at"])))
        if row.get("context"):
            statements.append(("INSERT INTO scheduler_decision_context (decision_id,context) VALUES (?,?)",
                               (maps["scheduler_decisions"][row["id"]], row["context"])))
    for row in tables.get("dispatch_feedback", []):
        if row["message_id"] not in messages:
            continue  # A branch can omit the rated message from the source backup.
        statements.append(("INSERT INTO dispatch_feedback (message_id,rating,should_be,note,created_at) VALUES (?,?,?,?,?)",
                           (messages[row["message_id"]], row["rating"], row["should_be"], row["note"], row["created_at"])))
    return statements


def record_statements(tables, room_id, maps):
    """Summaries, timings, attachment records and free-room requests attached to renumbered rows."""
    messages, members, requests = maps["messages"], maps["room_members"], maps["member_requests"]
    statements = [("INSERT INTO message_summaries (message_id,text,author) VALUES (?,?,?)",
                   (messages[row["message_id"]], remap_text(row["text"], messages), row["author"])) for row in tables.get("message_summaries", [])]
    statements += [("INSERT INTO message_host_experience (message_id,experience_id,text) VALUES (?,?,?)",
                    (messages[row["message_id"]], row["experience_id"], row["text"]))
                   for row in tables.get("message_host_experience", []) if row["message_id"] in messages]
    statements += [("INSERT INTO message_dispatch_reasons (message_id,reason) VALUES (?,?)",
                    (messages[row["message_id"]], remap_text(row["reason"], messages)))
                   for row in tables.get("message_dispatch_reasons", []) if row["message_id"] in messages]
    statements += [("INSERT INTO message_timings (message_id,elapsed_seconds) VALUES (?,?)", (messages[row["message_id"]], row["elapsed_seconds"]))
                   for row in tables.get("message_timings", [])]
    statements += [("""INSERT INTO attachments (id,room_id,message_id,position,file_name,content_type,size,sha256,actor,submission_id,created_at,cleared_at,storage)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""", (maps["attachments"][row["id"]], room_id, messages[row["message_id"]], row["position"], row["file_name"],
                                                           row["content_type"], row["size"], row["sha256"], row["actor"], row["submission_id"],
                                                           row["created_at"], row.get("cleared_at"),
                                                           "object" if row.get("storage") == "object" else None))
                   for row in tables.get("attachments", [])]
    statements += [("""INSERT INTO member_requests (id,room_id,member_id,message_id,status,answer_id,created_at,chain_id,batch_id,purpose,created_by)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (requests[row["id"]], room_id, members[row["member_id"]], messages[row["message_id"]],
                                                           "cancelled" if row["status"] in OPEN_REQUESTS else row["status"],
                                                           messages.get(row.get("answer_id")), row["created_at"],
                                                           messages.get(row.get("chain_id"), 0), messages.get(row.get("batch_id"), 0),
                                                           row.get("purpose", "ask"), row.get("created_by", "user")))
                   for row in tables.get("member_requests", [])]
    statements += [("INSERT INTO member_suggestions (message_id,member_id) VALUES (?,?)", (messages[row["message_id"]], members[row["member_id"]]))
                   for row in tables.get("member_suggestions", [])]
    statements += [("INSERT INTO message_withdrawals (message_id,kind,created_at) VALUES (?,?,?)", (messages[row["message_id"]], row["kind"], row["created_at"]))
                   for row in tables.get("message_withdrawals", [])]
    # Imported recommendations are history only: an open or waiting one no longer acts.
    statements += [("""INSERT INTO member_recommendations (message_id,room_id,member_id,provider,confidence,created_at,expires_at,status,mode)
                       VALUES (?,?,?,?,?,?,?,?,?)""", (messages[row["message_id"]], room_id, members[row["member_id"]], row["provider"], row["confidence"],
                                                       row["created_at"], row["expires_at"], "adopted" if row["status"] == "adopted" else "open", row.get("mode", "")))
                   for row in tables.get("member_recommendations", [])]
    statements += [("""INSERT INTO review_plans(room_id,batch_id,chain_id,host_id,reviewer_id,reviewer_name,
        config_version,member_revision,scope,implementers,status,review_batch_id) VALUES(?,?,?,?,?,?,'','',?,?,'imported',?)""",
        (room_id, messages[row["batch_id"]], messages.get(row["chain_id"], 0), members[row["host_id"]],
         members[row["reviewer_id"]], row["reviewer_name"], row["scope"], row["implementers"], messages.get(row.get("review_batch_id"))))
        for row in tables.get("review_plans", [])]
    return statements


def session_statements(tables, room_id, maps):
    """Restore session history and its provenance without restoring active work."""
    messages = maps["messages"]
    sessions = maps["discussion_sessions"]
    requests = maps["session_requests"]
    members = maps["room_members"]
    member_requests = maps["member_requests"]
    task_messages = {row["message_id"] for row in tables.get("task_message_sources", [])}
    task_messages.update(row["review_batch_id"] for row in tables.get("review_plans", []) if row.get("review_batch_id"))
    latest_visible_message = max((new for old, new in messages.items() if old not in task_messages), default=0)
    statements = []
    for row in tables.get("discussion_sessions", []):
        active = row["status"] in ("active", "paused")
        statements.append(("""INSERT INTO discussion_sessions
            (id,room_id,goal,status,started_message_id,ended_message_id,created_at)
            VALUES (?,?,?,?,?,?,?)""", (sessions[row["id"]], room_id, remap_text(row["goal"], messages),
                                          "concluded" if active else row["status"],
                                          remap_until(row.get("started_message_id"), messages),
                                          latest_visible_message if active else remap_until(row.get("ended_message_id"), messages),
                                          row["created_at"])))
    statements += [("""INSERT INTO discussion_conclusions
        (session_id,room_id,stop_reason,max_rounds,max_minutes,brief,state,state_until,concluded_at)
        VALUES (?,?,?,?,?,?,?,?,?)""", (sessions[row["session_id"]], room_id, row["stop_reason"],
                                           row["max_rounds"], row["max_minutes"], remap_text(row["brief"], messages),
                                           remap_text(row["state"], messages), remap_until(row["state_until"], messages),
                                           row["concluded_at"])) for row in tables.get("discussion_conclusions", [])]
    for name, fields in (("session_state", ("phase", "revision")),
                         ("session_limits", ("max_rounds", "max_minutes", "execution_minutes", "started_at", "stop_reason", "revision")),
                         ("session_round_budgets", ("base", "cap", "extra")),
                         ("session_pauses", ("paused_at", "paused_seconds")),
                         ("session_options", ("named_followup",))):
        columns = ("session_id", *fields)
        statements += [(f"INSERT INTO {name} ({','.join(columns)}) VALUES ({','.join('?' for _ in columns)})",
                        (sessions[row["session_id"]], *(row[field] for field in fields)))
                       for row in tables.get(name, [])]
    for row in tables.get("session_state", []):
        statements.append(("UPDATE session_state SET read_until=?,held_since=? WHERE session_id=?",
                           (remap_until(row["read_until"], messages), remap_until(row["held_since"], messages),
                            sessions[row["session_id"]])))
    statements += [("""INSERT INTO session_requests
        (id,session_id,round,position,member_id,purpose,question,status,member_request_id,submission_id,read_until,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""", (requests[row["id"]], sessions[row["session_id"]], row["round"], row["position"],
                                                members[row["member_id"]], row["purpose"], remap_text(row["question"], messages),
                                                "cancelled" if row["status"] in ("queued", "open") else row["status"],
                                                member_requests.get(row.get("member_request_id")), row["submission_id"],
                                                None if row.get("read_until") is None else remap_until(row["read_until"], messages),
                                                row["created_at"])) for row in tables.get("session_requests", [])]
    statements += [("""INSERT INTO task_message_sources
        (message_id,session_id,session_request_id,cause_kind,cause_message_id,cause_request_id)
        VALUES (?,?,?,?,?,?)""", (messages[row["message_id"]], sessions[row["session_id"]],
                                   requests[row["session_request_id"]], row["cause_kind"],
                                   messages.get(row.get("cause_message_id")),
                                   member_requests.get(row.get("cause_request_id"))))
                   for row in tables.get("task_message_sources", [])]
    return statements


def import_statements(tables, room, maps, control_hash):
    """Build the ordered writes that recreate one backup; the D1 adapter builds the same sequence."""
    statements = [*room_statements(tables, room, maps, control_hash), *member_statements(tables, room["id"], maps),
            *history_statements(tables, room["id"], maps), *settings_statements(tables, room, maps),
            *record_statements(tables, room["id"], maps),
            *session_statements(tables, room["id"], maps),
            ]
    owner_ids = {"room": {room["id"]: room["id"]}, "message": maps["messages"],
                 "member": maps["room_members"], "request": maps["member_requests"],
                 "session": maps["discussion_sessions"], "session_request": maps["session_requests"],
                 "decision": maps["scheduler_decisions"], "scheduler_decision": maps["scheduler_decisions"]}
    source_fields = {"room": {row["id"]: {"title": row.get("title"), "goal": row.get("goal"),
                                           "state_text": row.get("state_text")}
                               for row in tables.get("rooms", [])},
                     "message": {row["id"]: {"text": row.get("text")} for row in tables.get("messages", [])},
                     "session_request": {row["id"]: {"question": row.get("question")} for row in tables.get("session_requests", [])},
                     "decision": {row["id"]: {"label": row.get("label")} for row in tables.get("scheduler_decisions", [])},
                     "scheduler_decision": {row["id"]: {"label": row.get("label")} for row in tables.get("scheduler_decisions", [])}}
    for row in tables.get("stored_texts", []):
        owner_id = owner_ids.get(row["owner"], {}).get(row["owner_id"])
        if owner_id is not None:
            source_value = source_fields.get(row["owner"], {}).get(row["owner_id"], {}).get(row["field"])
            if source_value is None:
                raise ValueError(Text("备份中的翻译文本没有对应原文"))
            try:
                params = json.loads(row["params"])
                incoming_text(source_value, {"template": row["template"], "params": params})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                raise ValueError(Text("备份中的翻译文本与原文不一致")) from error
            template = row["template"]
            if (row["owner"], row["field"]) in (("message", "text"), ("session_request", "question")):
                template = remap_text(template, maps["messages"])
                params = {key: remap_text(value, maps["messages"]) if isinstance(value, str) else value
                          for key, value in params.items()}
                for key in re.findall(r"#\{([A-Za-z_][A-Za-z0-9_]*)\}", template):
                    value = params[key]
                    if str(value).isdigit() and int(value) in maps["messages"]:
                        mapped = maps["messages"][int(value)]
                        params[key] = str(mapped) if isinstance(value, str) else mapped
            statements.append(("INSERT INTO stored_texts(owner,owner_id,field,template,params) VALUES(?,?,?,?,?)",
                               (row["owner"], owner_id, row["field"], template, json.dumps(params, ensure_ascii=False))))
    return statements


def import_room(connection, backup, control_token):
    """Recreate a backup under the importer's control credential, or skip a room that already exists.

    Args:
        connection: SQLite connection; the caller commits.
        backup: The `完整数据.json` object of one room backup.
        control_token: The importer's new room control credential.

    Returns:
        `{"id", "title", "imported": True, "attachments": {backup ID: new ID}}`, or `{"id", "title", "skipped": True}` when the room exists.
    """
    control_hash = token_hash(control_token)
    if not control_hash:
        raise ValueError(Text('导入须提供 32–256 字符的房间控制凭据'))
    tables, room = backup_tables(backup)
    begin_write(connection)
    if connection.execute("SELECT 1 FROM rooms WHERE id=?", (room["id"],)).fetchone():
        return {"id": room["id"], "title": room["title"], "skipped": True}
    bases = {table: connection.execute(f"SELECT COALESCE(MAX(id),0) FROM {table}").fetchone()[0] for table in RENUMBERED}
    maps = id_maps(tables, bases)
    try:
        for sql, params in import_statements(tables, room, maps, control_hash):
            connection.execute(sql, params)
    except (KeyError, sqlite3.Error) as error:
        raise ValueError(Text('备份内容不完整或与本站数据冲突，未导入：{value1}', value1=error)) from error
    return {"id": room["id"], "title": room["title"], "imported": True,
            "attachments": maps["attachments"]}


def imported_attachment(connection, room_id, attachment_id, token, data):
    """Return an imported attachment record once the owner's uploaded bytes match it exactly."""
    require_owner(connection, room_id, token)
    row = connection.execute("SELECT * FROM attachments WHERE room_id=? AND id=?", (room_id, attachment_id)).fetchone()
    if row is None:
        raise LookupError(Text('附件不存在'))
    if row["storage"] == "object" or len(data) != row["size"] or hashlib.sha256(data).hexdigest() != row["sha256"]:
        raise ValueError(Text('附件内容与备份记录不一致'))
    return dict(row)
