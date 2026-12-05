"""Online room receipt, seat identity, and option-bound ruling verification.

Fetches room roster and messages via codiscuss CLI with per-(room, msg_id)
caching, without reading or printing credential tokens. Enforces server-bound
seat assignment, runtime heterogeneity evidence, same-row objection version
verification, question-answer field separation, and 1-to-1 candidate SHA binding.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from md_tables import read_utf8, split_md_row

MSG_REF_RE = re.compile(r"(?:([0-9a-f]{8,20}))?#(\d+)")
HEX_FP_RE = re.compile(r"\b([0-9a-fA-F]{8,64})\b")
IMG_PLACEHOLDER_RE = re.compile(r"\[图片\s*#(\d+)\]")
ATT_INDEX_RE = re.compile(r"附件\s*(\d+)")
USER_ATTACHMENT_RE = re.compile(r"(?:图片|附件)\s*#\s*(\d+)|附件\s*(\d+)")
ITEM_CODE_RE = re.compile(r"\b\d{2}-\d+\b|第\d{2}集_[^\s）)】》|]+")
REJECT_WORDS = re.compile(r"必须改|未通过|不通过|判废|退回|待审|待复核|自审")
OBJECTION_VERDICT_RE = re.compile(r"(?:^|[\s|：:*])(?:废|判废|必须改|未通过|不通过)(?:$|[\s|：:*。，；])")
PASS_WORD = re.compile(r"(?:^|[\s|：:，,。；;（(])通过(?:$|[\s|：:，,。；;）)])")
PROSE_PASS_CONCL_RE = re.compile(r"结论\s*[｜|:：]\s*通过|一致通过")
USER_REJECT_RE = re.compile(r"不同意|都不合适|都不太好|不行|重画|重抽|太奇怪")
RULING_CHAIN_RE = re.compile(
    r"(?:(?P<seat_tag>事实|真实感|连贯)?异议\s*(?P<rev>(?:[0-9a-f]{8,20})?#\d+)\s*->\s*)?"
    r"(?:免审授权\s*(?P<waive>(?:[0-9a-f]{8,20})?#\d+)\s*->\s*)?"
    r"提案\s*(?P<host>(?:[0-9a-f]{8,20})?#\d+)\s*->\s*"
    r"用户\s*(?P<user>(?:[0-9a-f]{8,20})?#\d+)\s*(?P<kind>裁定留存|选定)"
)
SEAT_NAME_MAP = {"事实": "rev_codex", "真实感": "rev_gemini", "连贯": "rev_cont"}
EVIDENCE_NAMES = {"review": "review-receipt.json", "proposal": "review-proposal.json"}
ROOM_ID_RE = re.compile(r"[0-9a-f]{8,20}")


def _resolve_cli_binary():
    """Locate codiscuss CLI executable on PATH."""
    for candidate in ("codiscuss.cmd", "codiscuss"):
        found = shutil.which(candidate)
        if found:
            return found
    return "codiscuss.cmd" if os.name == "nt" else "codiscuss"


def _load_sibling_task_meta(access_file):
    """Read non-secret sibling .task.json if present for authorized workflow seats & models."""
    if not access_file or not access_file.endswith(".access.json"):
        return "", {}, {}
    task_path = access_file[:-12] + ".task.json"
    if not os.path.isfile(task_path):
        return "", {}, {}
    try:
        task_data = json.loads(read_utf8(task_path))
    except (OSError, json.JSONDecodeError):
        return "", {}, {}
    room_id = task_data.get("room", "")
    by_name, label_to_name = {}, {}
    for item in task_data.get("room_roster") or []:
        if item.get("name"):
            by_name[item["name"]] = item
            if item.get("label"):
                label_to_name[item["label"]] = item["name"]
    auth_seats = {}
    for wm in (task_data.get("workflow") or {}).get("members") or []:
        card, mem = wm.get("card", ""), wm.get("member", "")
        resolved = mem if mem in by_name else label_to_name.get(mem, "")
        if card and resolved and card not in auth_seats:
            auth_seats[card] = resolved
    return room_id, by_name, auth_seats


class RoomClient:
    """Cached read-only wrapper around codiscuss room/message CLI commands."""

    def __init__(self, access_file="", seat_overrides=None, evidence_root=None, default_room=""):
        """Initialize CLI client using explicit access_file or DISCUSS_ACCESS_FILE."""
        self.cli = _resolve_cli_binary()
        self.access_file = access_file or os.environ.get("DISCUSS_ACCESS_FILE", "")
        self.seat_overrides = dict(seat_overrides or {})
        self.evidence_root = evidence_root
        self.default_room = default_room
        self._task_room, self._task_roster, self._task_seats = _load_sibling_task_meta(self.access_file)
        self._msg_cache = {}
        self._roster_cache = {}
        self._attachment_hashes = {}

    def is_configured(self):
        """Return True if an access credential file path is configured."""
        return bool(self.access_file and os.path.isfile(self.access_file))

    def _run_json(self, sub_args, timeout=20):
        """Invoke codiscuss CLI without reading credential contents and parse JSON."""
        env = dict(os.environ)
        if self.access_file:
            env["DISCUSS_ACCESS_FILE"] = self.access_file
        try:
            proc = subprocess.run(
                [self.cli] + list(sub_args),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=timeout,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return False, f"调用 {self.cli} 超时或异常（待核）：{exc}"
        try:
            payload = json.loads(proc.stdout or "{}")
        except json.JSONDecodeError:
            return False, f"CLI 返回非 JSON（exit={proc.returncode}）"
        if not payload.get("ok"):
            err_msg = (payload.get("error") or {}).get("message", f"exit={proc.returncode}")
            return False, err_msg
        return True, payload.get("data") or {}

    def get_roster(self, room_id=""):
        """Return cached {room_id, members, authorized_seats} for room_id."""
        room_id = room_id or self.default_room
        key = room_id or "__current__"
        if key in self._roster_cache:
            return self._roster_cache[key]
        ok, data = self._run_json(["room", "view"] + ([room_id] if room_id else []))
        if not ok:
            self._roster_cache[key] = (False, data)
            return False, data
        actual_room = data.get("id") or (data.get("room") or {}).get("id", room_id)
        members = {}
        for item in data.get("members", []):
            name = item.get("name", "")
            if not name:
                continue
            merged = dict(self._task_roster.get(name, {}), **item) if actual_room == self._task_room else dict(item)
            members[name] = merged
        seats = dict(self._task_seats) if actual_room == self._task_room else {}
        result = (True, {"room_id": actual_room, "members": members, "authorized_seats": seats})
        self._roster_cache[key] = result
        if actual_room:
            self._roster_cache[actual_room] = result
        return result

    def get_message(self, ref_str):
        """Fetch a message by '#12345' or 'room#12345' with in-memory caching."""
        match = MSG_REF_RE.fullmatch(ref_str.strip())
        if not match:
            return False, f"消息号格式非法：{ref_str}"
        explicit_room, msg_id = match.group(1), match.group(2)
        room_id = explicit_room or self.default_room
        cache_key = (room_id, msg_id)
        if cache_key in self._msg_cache:
            return self._msg_cache[cache_key]
        args = ["message", "view"] + ([room_id, msg_id] if room_id else [msg_id])
        ok, data = self._run_json(args)
        if not ok and not explicit_room and self._task_room and self._task_room != room_id:
            ok2, data2 = self._run_json(["message", "view", self._task_room, msg_id])
            if ok2:
                ok, data = ok2, data2
        result = (True, data) if ok else (False, f"读取消息 {ref_str} 失败：{data}")
        self._msg_cache[cache_key] = result
        return result

    def attachment_sha256(self, room_id, attachment):
        """Use the server digest, or hash the original bytes of a stored object."""
        digest = attachment.get("sha256") or ""
        if digest or attachment.get("storage") != "object":
            return digest
        ident = attachment.get("id") or ""
        if not attachment.get("stored") or not ROOM_ID_RE.fullmatch(room_id) or not re.fullmatch(r"[0-9a-f]{32}", ident):
            raise ValueError("对象存储附件不可读取")
        key = (room_id, ident)
        if key not in self._attachment_hashes:
            ok, detail = self._run_json(["attachment", "download", room_id, ident], timeout=120)
            if not ok or not isinstance(detail.get("path"), str) or not detail["path"]:
                raise ValueError(f"无法读取下载的原附件 {ident}")
            with Path(detail["path"]).open("rb") as stream:
                self._attachment_hashes[key] = hashlib.file_digest(stream, "sha256").hexdigest()
        return self._attachment_hashes[key]


def check_reviewer_identity(client, msg_data, seat_key):
    """Verify msg_data author is the designated active reviewer seat (and heterogeneous for rev_cont)."""
    msg_id, author = msg_data.get("id"), msg_data.get("author", "")
    if not author or msg_data.get("source") == "user" or author == "用户":
        return False, f"#{msg_id} 作者是用户而非独立审图席"
    ok, roster_info = client.get_roster(msg_data.get("room_id", ""))
    if not ok:
        return False, f"#{msg_id} 无法读取房间名单核实席位身份（待核）：{roster_info}"
    members = roster_info["members"]
    member = members.get(author)
    if not member:
        return False, f"#{msg_id} 作者 {author} 不在当前房间名单中（身份待核）"
    if member.get("role") == "host":
        return False, f"#{msg_id} 作者 {author} 是主持人（出图人），严禁自审签收"
    if member.get("access") != "runner":
        return False, f"#{msg_id} 作者 {author} 非本机可看图执行席（access={member.get('access')}）"
    expected_member = client.seat_overrides.get(seat_key) or roster_info.get("authorized_seats", {}).get(seat_key, "")
    if expected_member and author != expected_member:
        return False, f"#{msg_id} 作者 {author} 与本房间绑定的 {seat_key} 席位 {expected_member} 不符"
    if not expected_member and seat_key in ("rev_codex", "rev_gemini", "rev_cont"):
        if not author.endswith("-" + seat_key):
            return False, f"#{msg_id} 作者 {author} 不是本房间获准的 {seat_key} 专席"
    if seat_key == "rev_cont":
        maker_name = client.seat_overrides.get("maker", "")
        maker_m = members.get(maker_name) if maker_name else next((m for m in members.values() if m.get("role") == "host"), None)
        if not maker_m:
            return False, f"#{msg_id} 无法定位出图人席位以核验连贯席异构性（待核）"
        m_ad, h_ad = member.get("adapter", ""), maker_m.get("adapter", "")
        m_mod = member.get("actual_model") or member.get("model") or ""
        h_mod = maker_m.get("actual_model") or maker_m.get("model") or ""
        if not (bool(m_ad and h_ad and m_ad != h_ad) or bool(m_mod and h_mod and m_mod != h_mod)):
            return False, f"#{msg_id} 审图·连贯（{author}）与出图人同适配器且无模型异构证据（待核）"
    return True, author


def match_same_row_verdict(msg_text, target_id, expected_sha256):
    """Verify a single row/line in msg_text matches target_id, fingerprint, and 通过."""
    exp_low = expected_sha256.lower()
    short_target = os.path.basename(target_id) if target_id.startswith("成图/") else target_id
    for raw_line in msg_text.splitlines():
        cells = split_md_row(raw_line)
        if cells is not None:
            has_target = any(c.strip("`") in (target_id, short_target) for c in cells)
        else:
            has_target = target_id in raw_line or (not target_id.startswith("成图/") and short_target in raw_line)
        if not has_target:
            continue
        fps = [tok.lower() for tok in HEX_FP_RE.findall(raw_line)]
        if not any(exp_low.startswith(tok) for tok in fps):
            continue
        if REJECT_WORDS.search(raw_line):
            return False, f"原回执同行列有退回/待审判词：{raw_line.strip()}"
        if cells is not None and any(c == "通过" for c in cells):
            return True, ""
        if cells is None and PASS_WORD.search(raw_line):
            return True, ""
    return False, f"原回执未找到同时包含「{target_id}」、指纹前缀 {exp_low[:8]} 且判「通过」的同一行"


FILE_RECEIPT_CUTOVER = datetime(2026, 12, 2, 9, 55, tzinfo=timezone.utc)


def _is_legacy_message(message):
    try:
        created = datetime.fromisoformat(message.get("created_at") or "")
        return created.tzinfo is not None and created < FILE_RECEIPT_CUTOVER
    except (TypeError, ValueError):
        return False


def _bound_rows(client, message, kind):
    """Read the project copy only when it matches a same-author room attachment."""
    name = EVIDENCE_NAMES[kind]
    attachments = [item for item in message.get("attachments") or [] if item.get("file_name") == name]
    room_id, msg_id = message.get("room_id", ""), message.get("id")
    root = getattr(client, "evidence_root", None)
    if not ROOM_ID_RE.fullmatch(room_id) or type(msg_id) is not int or msg_id <= 0:
        raise ValueError("文件回执缺少有效的房间号或消息号")
    path = Path(root) / "审签" / f"{room_id}#{msg_id}.json" if root else None
    if not attachments and (path is None or not path.exists()) and _is_legacy_message(message):
        return None
    if (len(attachments) != 1 or not path or message.get("submitted_by") != message.get("author")
            or attachments[0].get("actor") not in (None, message.get("author"))):
        raise ValueError(f"#{msg_id} 的项目回执须来自该消息作者附带的唯一 {name}")
    try:
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != client.attachment_sha256(room_id, attachments[0]):
            raise ValueError("项目文件与该作者上传的附件字节不一致")
        data = json.loads(raw)
    except (OSError, UnicodeError, ValueError) as exc:
        raise ValueError(f"#{msg_id} 无法核验 {path.name}：{exc}") from exc
    if not isinstance(data, dict) or data.get("schema") != f"story-illust-{kind}-v1":
        raise ValueError(f"#{msg_id} 文件格式不符")
    rows = data.get("rows")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError(f"#{msg_id} 文件缺少有效回执行")
    return rows


def _match_file_verdict(rows, target, sha256, verdict):
    """Require exactly one row for the target, with the complete digest and observed evidence."""
    matches = [row for row in rows if row.get("target") == target]
    if len(matches) != 1:
        return False, f"文件须恰有一行对应「{target}」"
    row = matches[0]
    if row.get("sha256") != sha256 or row.get("verdict") != verdict:
        return False, f"「{target}」的文件摘要或结论不符"
    if not isinstance(row.get("observation"), str) or not row["observation"].strip():
        return False, f"「{target}」缺少审图实看记录"
    return True, ""


def verify_reviewer_receipt(client, ref_str, target_id, expected_sha256, seat_key):
    """Verify one independent reviewer receipt message for target_id + expected_sha256."""
    ok, msg = client.get_message(ref_str)
    if not ok:
        return False, msg, ""
    id_ok, author_or_err = check_reviewer_identity(client, msg, seat_key)
    if not id_ok:
        return False, author_or_err, ""
    try:
        rows = _bound_rows(client, msg, "review")
    except ValueError as exc:
        return False, str(exc), ""
    row_ok, reason = (_match_file_verdict(rows, target_id, expected_sha256, "通过") if rows is not None
                      else match_same_row_verdict(msg.get("text", ""), target_id, expected_sha256))
    if not row_ok:
        return False, f"{ref_str} {reason}", ""
    return True, "", author_or_err


def _verify_objection_message(client, rev_ref, seat_key, target_aliases, expected_sha256):
    """Verify rev_ref is by seat_key and objected to target_aliases on the same row/section."""
    ok, rev_msg = client.get_message(rev_ref)
    if not ok:
        return False, rev_msg, ""
    rev_ok, author_or_err = check_reviewer_identity(client, rev_msg, seat_key)
    if not rev_ok:
        return False, author_or_err, ""
    try:
        rows = _bound_rows(client, rev_msg, "review")
    except ValueError as exc:
        return False, str(exc), ""
    if rows is not None:
        ok, reason = _match_file_verdict(rows, target_aliases[0], expected_sha256, "必须改")
        return ok, reason, author_or_err if ok else ""
    text, exp_low = rev_msg.get("text", ""), expected_sha256.lower()
    alias_set = {a for a in target_aliases if a}
    for alias in alias_set:
        if re.search(r"(?:不重审|未重审|跳过)[^\n。；]*" + re.escape(alias), text):
            return False, f"异议消息 {rev_ref} 明确声明未审「{alias}」，属于错引回执", ""
    table_hits = []
    for raw_line in text.splitlines():
        cells = split_md_row(raw_line)
        if cells is not None and any(c.strip("`") in alias_set for c in cells):
            table_hits.append((raw_line, cells))
    if table_hits:
        for raw_line, cells in table_hits:
            if any(c.strip() == "通过" for c in cells) or not OBJECTION_VERDICT_RE.search(raw_line):
                return False, f"异议消息 {rev_ref} 表格同行列未判必须改/判废（不能拿通过行充当异议）：{raw_line.strip()}", ""
            fps = [tok.lower() for tok in HEX_FP_RE.findall(raw_line)]
            if not fps or not any(exp_low.startswith(f) for f in fps):
                return False, f"异议消息 {rev_ref} 表格同行列版本指纹与当前目标 {exp_low[:8]} 不一致", ""
        return True, "", author_or_err
    prose_blocks = re.split(r"\n(?=#{2,4}\s|\*\*(?!结论|判定)[^*\n]+\*\*\s*$)", text, flags=re.M)
    sec_hits = [b for b in prose_blocks if b.strip() and any(a in b.splitlines()[0] for a in alias_set)]
    if not sec_hits:
        return False, f"异议消息 {rev_ref} 未找到针对 {target_aliases[0]} 的评审条目", ""
    for block in sec_hits:
        fps = [tok.lower() for tok in HEX_FP_RE.findall(block)]
        if fps and not any(exp_low.startswith(f) for f in fps):
            return False, f"异议消息 {rev_ref} 段落指纹与当前目标 {exp_low[:8]} 不一致", ""
        if PROSE_PASS_CONCL_RE.search(block) and not OBJECTION_VERDICT_RE.search(block):
            return False, f"异议消息 {rev_ref} 针对 {target_aliases[0]} 的结论为通过，非异议回执", ""
    if not any(OBJECTION_VERDICT_RE.search(b) for b in sec_hits):
        return False, f"异议消息 {rev_ref} 中针对 {target_aliases[0]} 的段落未见必须改/判废结论", ""
    return True, "", author_or_err


def _extract_answer_segment(line, target_aliases):
    """Strip question-card stem before outer colon (or leading target alias) to isolate user answer."""
    stripped = line.strip()
    if stripped.startswith("回答问题"):
        return ""
    depth = 0
    for idx, ch in enumerate(stripped):
        if ch in "（(":
            depth += 1
        elif ch in "）)" and depth > 0:
            depth -= 1
        elif ch in "：:" and depth == 0:
            return stripped[idx + 1:].strip()
    cleaned = re.sub(r"^[-*•]\s*", "", stripped)
    for alias in sorted((a for a in target_aliases if a), key=len, reverse=True):
        if cleaned.startswith(alias):
            cleaned = cleaned[len(alias):].strip()
            break
    return cleaned


def _parse_user_choice_for_target(u_text, target_aliases):
    """Extract (choice_kind, choice_token, err) strictly from user answer fields."""
    has_alias = any(a and a in u_text for a in target_aliases)
    if has_alias:
        matched_lines = [ln for ln in u_text.splitlines() if any(a and a in ln for a in target_aliases)]
        ans_parts = [_extract_answer_segment(ln, target_aliases) for ln in matched_lines]
    elif ITEM_CODE_RE.findall(u_text):
        return "", "", f"用户回复列举了 {ITEM_CODE_RE.findall(u_text)} 但未包含 {target_aliases[0]}，关联待核"
    elif "：" in u_text or ":" in u_text:
        ans_parts = [_extract_answer_segment(ln, target_aliases) for ln in u_text.splitlines()]
    else:
        ans_parts = [u_text.strip()]
    ans_text = "\n".join(p for p in ans_parts if p).strip()
    if not ans_text:
        return "", "", f"用户回复缺少针对 {target_aliases[0]} 的回答内容"
    if USER_REJECT_RE.search(ans_text):
        return "", "", f"用户回复含否定/退回意见：{ans_text}"
    lead_opt = re.match(r"^\s*([A-Ea-e])(?:\s*$|\s*[（(：:—-])", ans_text)
    if lead_opt:
        return "opt", lead_opt.group(1).upper(), ""
    opt_m = re.search(r"(?:方案|候选|选项|选)\s*[：:]*\s*([A-Ea-e1-9])\b", ans_text)
    if opt_m:
        return "opt", opt_m.group(1).upper(), ""
    att_refs = set(USER_ATTACHMENT_RE.findall(ans_text))
    if len(att_refs) > 1:
        return "", "", "用户回复引用了不止一个附件"
    if att_refs:
        room_number, position = att_refs.pop()
        return ("room_att_num", room_number, "") if room_number else ("att_num", position, "")
    bare_num = re.fullmatch(r"\s*([1-9])\s*", ans_text)
    if bare_num:
        return "opt", bare_num.group(1), ""
    if re.match(r"^\s*(?:同意|通过|可以|行|好|留|保留|沿用)(?:\s*$|[，,。！!\s])", ans_text):
        return "agree", "", ""
    return "", "", f"无法从用户回答字段唯一解析选项或确认结论（待核）：{ans_text[:40]}"


def _attachment_positions(attachments, kind, token):
    """Resolve local positions and room-wide attachment numbers independently."""
    if kind == "att_num":
        return [int(token)] if 1 <= int(token) <= len(attachments) else []
    return [i for i, item in enumerate(attachments, 1) if str(item.get("number")) == token]


def _bind_choice_to_proposal_sha(host_msg, choice_pair, target_aliases, expected_sha256):
    """Bind (choice_kind, choice_tok) to the single matching candidate SHA-256 in host_msg."""
    choice_kind, choice_tok = choice_pair
    text, atts, exp_low = host_msg.get("text", ""), host_msg.get("attachments") or [], expected_sha256.lower()
    sorted_tags = sorted({int(t) for t in IMG_PLACEHOLDER_RE.findall(text)})
    is_bijective = len(sorted_tags) == len(atts) > 0 and sorted_tags[-1] - sorted_tags[0] + 1 == len(atts)
    tag_to_idx = {str(n): idx for idx, n in enumerate(sorted_tags)} if is_bijective else {}
    if choice_kind in ("att_num", "room_att_num"):
        positions = _attachment_positions(atts, choice_kind, choice_tok)
        if len(positions) != 1:
            return False, f"提案 #{host_msg.get('id')} 不存在附件 {choice_tok}"
        return (atts[positions[0] - 1].get("sha256", "").lower() == exp_low), f"提案 #{host_msg.get('id')} 附件 {choice_tok} 摘要与现行成图不符"
    blocks = re.split(r"\n(?=\d+\.\s+|#{2,4}\s+)", text)
    scope = "\n".join(b for b in blocks if any(a and a in b for a in target_aliases)) or text
    if not any(a and (a in text or any(a in (att.get("file_name", "")) for att in atts)) for a in target_aliases):
        return False, f"提案 #{host_msg.get('id')} 未提及目标 {target_aliases[0]}"
    if choice_kind == "opt":
        opt_pat = rf"^\s*(?:[-*•]|\d+\.)\s*(?:\*\*)?(?:候选|方案|选项)\s*{re.escape(choice_tok)}\b"
        opt_lines = [ln for ln in scope.splitlines() if re.search(opt_pat, ln, re.I)]
        if not opt_lines:
            return False, f"提案 #{host_msg.get('id')} 未找到目标下的选项定义行 {choice_tok}（待核）"
        opt_blob = "\n".join(opt_lines)
        fps = [tok.lower() for tok in HEX_FP_RE.findall(opt_blob)]
        if fps:
            return any(exp_low.startswith(f) for f in fps), f"选项 {choice_tok} 正文指纹与现行成图不符"
        tags = IMG_PLACEHOLDER_RE.findall(opt_blob)
        if len(tags) == 1 and tag_to_idx.get(tags[0], 999) < len(atts):
            att_sha = atts[tag_to_idx[tags[0]]].get("sha256", "").lower()
            return (att_sha == exp_low), f"提案 #{host_msg.get('id')} 选项 {choice_tok} 附件摘要 {att_sha[:8]} 与现行成图 {exp_low[:8]} 不一致"
        opt_atts = ATT_INDEX_RE.findall(opt_blob)
        if len(opt_atts) == 1 and 0 <= int(opt_atts[0]) - 1 < len(atts):
            att_sha = atts[int(opt_atts[0]) - 1].get("sha256", "").lower()
            return (att_sha == exp_low), f"提案 #{host_msg.get('id')} 选项 {choice_tok} 附件 {opt_atts[0]} 摘要不符"
        t_name = os.path.basename(target_aliases[0])
        hdr_m = re.search(rf"附件\s*(\d+)\s*[`*_]*{re.escape(t_name)}", scope.splitlines()[0]) if scope else None
        is_def = re.search(rf"(?:候选|方案|选项)\s*{re.escape(choice_tok)}\s*[（(][^）)]*默认", opt_blob, re.I)
        if hdr_m and is_def and 0 <= int(hdr_m.group(1)) - 1 < len(atts):
            att_sha = atts[int(hdr_m.group(1)) - 1].get("sha256", "").lower()
            return (att_sha == exp_low), f"提案 #{host_msg.get('id')} 默认选项 {choice_tok} 附件摘要不符"
        return False, f"提案 #{host_msg.get('id')} 未能将选项 {choice_tok} 唯一绑定到对应独立附件或指纹（待核）"
    fps = [tok.lower() for tok in HEX_FP_RE.findall(scope)]
    if fps:
        return any(exp_low.startswith(f) for f in fps), "提案正文指纹与现行成图不符"
    named = [a for a in atts if os.path.basename(target_aliases[0]) == a.get("file_name")]
    if len(named) == 1:
        return (named[0].get("sha256", "").lower() == exp_low), "提案同名附件摘要与现行成图不符"
    return False, f"提案 #{host_msg.get('id')} 缺少唯一绑定目标成图字节的指纹或附件（待核）"


def _bind_file_choice(client, rows, host_msg, choice, target, sha256):
    """Bind the user's choice to one candidate in the host's project file and actual attachments."""
    kind, token = choice
    attachments = host_msg.get("attachments") or []
    candidates = [row for row in rows if row.get("target") == target]
    if kind == "opt":
        candidates = [row for row in candidates if row.get("choice") == token]
    elif kind in ("att_num", "room_att_num"):
        positions = _attachment_positions(attachments, kind, token)
        if len(positions) != 1:
            return False, f"提案未唯一定位附件 {token}"
        candidates = [row for row in candidates if type(row.get("attachment")) is int and row["attachment"] in positions]
    elif kind == "agree" and len(candidates) > 1:
        candidates = [row for row in candidates if row.get("recommended") is True]
    if len(candidates) != 1:
        return False, f"提案文件须为「{target}」的所选项绑定唯一候选"
    row = candidates[0]
    index = row.get("attachment")
    if type(index) is not int or not 1 <= index <= len(attachments):
        return False, "提案文件未绑定有效的候选图附件"
    attachment = attachments[index - 1]
    if not (attachment.get("content_type") or "").startswith("image/"):
        return False, "提案绑定的附件不是候选图片"
    try:
        actual = client.attachment_sha256(host_msg["room_id"], attachment)
    except (OSError, ValueError) as exc:
        return False, str(exc)
    if row.get("sha256") != sha256 or actual != sha256:
        return False, "提案文件或候选图附件与现行成图字节不符"
    return True, ""


def verify_user_ruling_chain(client, chain_text, target_aliases, expected_sha256):
    """Verify contested retention or pre-authorized direct pick chain."""
    match = RULING_CHAIN_RE.search(chain_text)
    if not match:
        return False, f"裁定链格式不符合规范：{chain_text}", ""
    rev_author = ""
    if match.group("rev"):
        seat_key = SEAT_NAME_MAP.get(match.group("seat_tag") or "", "any")
        ok_r, err_r, rev_author = _verify_objection_message(
            client, match.group("rev"), seat_key, target_aliases, expected_sha256
        )
        if not ok_r:
            return False, err_r, ""
    ok_h, host_msg = client.get_message(match.group("host"))
    ok_u, user_msg = client.get_message(match.group("user"))
    if not ok_h or not ok_u:
        return False, (host_msg if not ok_h else user_msg), ""
    if match.group("waive"):
        ok_w, w_msg = client.get_message(match.group("waive"))
        if not ok_w or w_msg.get("source") != "user":
            return False, f"免审授权消息 {match.group('waive')} 非用户发出或不可读", ""
        if w_msg.get("room_id") != host_msg.get("room_id") or int(w_msg["id"]) >= int(host_msg["id"]):
            return False, f"免审授权 {match.group('waive')} 必须早于同房间提案 {match.group('host')}", ""
    ok_ros, ros = client.get_roster(host_msg.get("room_id", ""))
    if not ok_ros or (ros["members"].get(host_msg.get("author", "")) or {}).get("role") != "host":
        return False, f"提案消息 {match.group('host')} 作者不是本房间主持人（身份待核）", ""
    if user_msg.get("source") != "user" or user_msg.get("room_id") != host_msg.get("room_id"):
        return False, f"决定消息 {match.group('user')} 非同房间用户回复", ""
    if int(user_msg.get("id", 0)) <= int(host_msg.get("id", 0)):
        return False, f"用户决定 {match.group('user')} 必须晚于主持人提案 {match.group('host')}", ""
    c_kind, c_tok, c_err = _parse_user_choice_for_target(user_msg.get("text", ""), target_aliases)
    if c_err:
        return False, f"{match.group('user')} {c_err}", ""
    try:
        rows = _bound_rows(client, host_msg, "proposal")
    except ValueError as exc:
        return False, str(exc), ""
    if rows is None:
        sha_ok, sha_err = _bind_choice_to_proposal_sha(host_msg, (c_kind, c_tok), target_aliases, expected_sha256)
    else:
        sha_ok, sha_err = _bind_file_choice(client, rows, host_msg, (c_kind, c_tok), target_aliases[0], expected_sha256)
    return (sha_ok, "" if sha_ok else sha_err, rev_author)
