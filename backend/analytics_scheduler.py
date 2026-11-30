"""Aggregate persisted scheduler decisions for the owner analytics report."""
import json
from collections import defaultdict

from .free_room import OWNER_INTERRUPT_RESULT, OWNER_REWIND_RESULT, OWNER_STOP_RESULT

EXAMPLES = 5
COUNTS = ("calls", "applied", "delegated", "to_host", "failed", "low_confidence", "overridden")
USER_STOP_RESULTS = (OWNER_INTERRUPT_RESULT, OWNER_STOP_RESULT)
DECISIONS = """SELECT d.*, c.context, t.detail, f.rating, f.note,
    d.applied=1 AND (
        EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=d.after_message_id
               AND w.created_at>=unixepoch(d.created_at))
        OR EXISTS(
            SELECT 1 FROM member_requests r
            LEFT JOIN member_executions e ON e.id=r.execution_id
            LEFT JOIN message_withdrawals w ON w.message_id=r.answer_id
            WHERE r.message_id=d.after_message_id AND r.room_id=d.room_id
              AND ((e.result IN (?,?,?) AND (e.finished_at=0 OR e.finished_at>=unixepoch(d.created_at)))
                   OR w.created_at>=unixepoch(d.created_at))
        )
    ) AS overridden
    FROM scheduler_decisions d
    JOIN room_directory room ON room.room_id=d.room_id AND room.system_kind=''
    LEFT JOIN scheduler_decision_context c ON c.decision_id=d.id
    LEFT JOIN scheduler_decision_details t ON t.decision_id=d.id
    LEFT JOIN scheduler_feedback f ON f.decision_id=d.id
    WHERE unixepoch(d.created_at)>=? AND unixepoch(d.created_at)<?
    ORDER BY d.created_at DESC, d.id DESC"""


def low_confidence(row, context, scene, questions):
    """Use the selected action's threshold, not the mere absence of an applied action."""
    if row["confidence"] is None or context.get("model_judgment") is False:
        return False
    if row["applied"] and scene != "goal":
        return False
    choice = questions[0].get("choice") if questions else None
    threshold = context.get("threshold")
    if choice is None:
        # Old rows may have only the explicit uncertainty label, with no structured choice.
        label = row["label"]
        return label.startswith(("拿不准，", "Uncertain;")) or (
            label.startswith("倾向") and "，把握不足，" in label
        ) or (label.startswith("Leaning toward ") and ", but uncertain;" in label)
    if scene in ("review", "sequence", "goal"):
        if choice != {"review": "review", "sequence": "continue", "goal": "wait"}[scene]:
            return False
    elif scene == "round" and len(questions) > 1:
        if choice != "continue":
            return False
        first = questions[1]
        # On a first-speaker fallback the runner stores the second question's confidence.
        if row["label"].startswith(("下一轮首位没有明确依据", "Next round's first speaker is uncertain")):
            if first.get("choice") in (None, "__host__"):
                return False
        else:
            threshold = context.get("wide_threshold")
    elif choice in ("__host__", "__none__"):
        return False
    elif scene == "route" and (choice in ("__all__", "__all_seq__") or (
            isinstance(choice, str) and choice.startswith("__some__:"))):
        threshold = context.get("wide_threshold")
    if type(threshold) in (float, int):
        return row["confidence"] < threshold
    label = row["label"]
    return "，把握不足，" in label or label.startswith(("拿不准，", "Uncertain;")) or ", but uncertain;" in label


def read_json(value, fallback):
    """Use the expected container for missing or damaged imported JSON."""
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError, RecursionError):
        return fallback
    return parsed if isinstance(parsed, type(fallback)) else fallback


def decision_values(row):
    """Read one decision and its optional detail, taking latency once per model call."""
    context = read_json(row["context"], {})
    questions = [item for item in read_json(row["detail"], []) if isinstance(item, dict)]
    choices = questions[0].get("choices") if questions else None
    scene = (context["scene"] if isinstance(context.get("scene"), str) else "") or (
        "round" if row["kind"] == "round" else
        "interjection" if isinstance(choices, list) and "__note__" in choices else "route"
    )
    duration = next((item["duration_ms"] for item in questions
                     if type(item.get("duration_ms")) in (float, int) and item["duration_ms"] >= 0), None)
    failed = context.get("model_judgment") is False or row["confidence"] is None
    wakes_host = scene == "goal" and bool(questions) and questions[0].get("choice") == "continue"
    outcome = ("failed" if failed else "low_confidence" if low_confidence(row, context, scene, questions)
               else "delegated" if row["applied"] and not wakes_host else "to_host")
    counts = dict.fromkeys(COUNTS, 0)
    counts.update(calls=1, applied=int(row["applied"]), overridden=int(row["overridden"]))
    counts[outcome] = 1
    model, mode, prompt = (context.get(key) for key in ("model", "mode", "prompt"))
    group = (row["provider"], model if isinstance(model, str) else "", scene,
             mode if isinstance(mode, str) else "", prompt if type(prompt) in (int, float, str) else None)
    return group, scene, counts, duration


def add_decision(bucket, row, counts, duration):
    """Add one decision to a full bucket or to a lightweight counts-only bucket."""
    for key, value in counts.items():
        bucket[key] += value
    if "feedback" not in bucket:
        return
    if row["rating"] in bucket["feedback"]:
        bucket["feedback"][row["rating"]] += 1
    if duration is not None:
        bucket["duration_ms"].append(duration)
    example = {"decision_id": row["id"], "room_id": row["room_id"], "message_id": row["after_message_id"],
               "label": row["label"], "note": row["note"] or ""}
    if counts["failed"] and len(bucket["failed_examples"]) < EXAMPLES:
        bucket["failed_examples"].append(example)
    if (counts["low_confidence"] or counts["overridden"] or row["rating"] == "bad"
            ) and len(bucket["issue_examples"]) < EXAMPLES:
        bucket["issue_examples"].append(example)


def bucket():
    """Return an empty full aggregate with a temporary latency sample list."""
    return {**dict.fromkeys(COUNTS, 0), "feedback": {"good": 0, "bad": 0},
            "duration_ms": [], "failed_examples": [], "issue_examples": []}


def add_example_texts(connection, buckets):
    """Load templates only for retained examples, once per decision across all buckets."""
    examples = defaultdict(list)
    for target in buckets:
        for key in ("failed_examples", "issue_examples"):
            for item in target[key]:
                examples[item["decision_id"]].append(item)
    if not examples:
        return
    texts = defaultdict(dict)
    for decision_id, field, template, params in connection.execute("""SELECT owner_id,field,template,params
        FROM stored_texts WHERE owner='decision' AND owner_id IN (SELECT value FROM json_each(?))""",
        (json.dumps(list(examples)),)):
        texts[decision_id][field] = {"template": template, "params": read_json(params, {})}
    for decision_id, items in examples.items():
        for item in items:
            item["texts"] = texts[decision_id]


def scheduler_quality(connection, start, end, distribution):
    """Summarize [start, end) by provider/model/scene/mode/prompt in one batched read."""
    summary, groups, scenes = bucket(), defaultdict(bucket), defaultdict(bucket)
    for row in connection.execute(DECISIONS, (*USER_STOP_RESULTS, OWNER_REWIND_RESULT, start, end)):
        group, scene, counts, duration = decision_values(row)
        for target in (summary, groups[group], scenes[scene]):
            add_decision(target, row, counts, duration)
    buckets = (summary, *groups.values(), *scenes.values())
    add_example_texts(connection, buckets)
    for target in buckets:
        durations = target["duration_ms"]
        target["duration_ms"] = {**distribution(durations), "max": max(durations, default=None)}
    versions = [{"provider": provider, "model": model, "scene": scene, "mode": mode, "prompt": prompt, **values}
                for (provider, model, scene, mode, prompt), values in groups.items()]
    return {"summary": summary, "groups": sorted(versions, key=lambda item: -item["calls"]), "scenes": dict(scenes)}
