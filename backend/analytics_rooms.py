"""Per-room model usage and delivery metrics for the current and comparison periods."""
from bisect import bisect_right
from collections import Counter, defaultdict

from .free_room import OWNER_INTERRUPT_RESULT, OWNER_STOP_RESULT

TOKEN_WEIGHTS = {"input": 1, "cache_read": 0.1, "cache_write": 1.25, "output": 5}
STOP_RESULTS = {OWNER_INTERRUPT_RESULT, OWNER_STOP_RESULT}


def _bucket():
    return dict(runs=0, covered=0, seconds=0, tokens=0, waste=0, stopped=0, ended=0,
                first=0, user_stop_requests=0, raw=Counter(), failures=Counter(), deliveries=[])


def _ratio(part, total):
    return part / total if total else None


def _run(bucket, run, raw):
    seconds = max(0, run["finished_at"] - run["created_at"])
    tokens = sum(raw[key] * weight for key, weight in TOKEN_WEIGHTS.items()) if raw else 0
    bucket["runs"] += 1
    bucket["covered"] += raw is not None
    bucket["seconds"] += seconds
    bucket["tokens"] += tokens
    if raw:
        bucket["raw"].update({key: raw[key] for key in TOKEN_WEIGHTS})
    stopped = run["status"] == "cancelled" and run["result"] in STOP_RESULTS
    if run["status"] in ("failed", "cancelled"):
        bucket["waste"] += tokens
    if run["status"] == "failed":
        bucket["failures"][run["failure_class"] or "unknown"] += 1
    if stopped:
        bucket["stopped"] += 1


def _request(bucket, row):
    bucket["ended"] += 1
    bucket["user_stop_requests"] += row["reason"] == "user_stop"
    if row["status"] == "completed" and row["answered"] and not row["withdrawal"]:
        bucket["first"] += not row["had_retry"]
        if row["answered"] >= row["created_at"]:
            bucket["deliveries"].append(row["answered"] - row["created_at"])


def _finish(bucket):
    ordered = sorted(bucket.pop("deliveries"))
    for name, fraction in (("p50", .5), ("p90", .9)):
        bucket[name] = ordered[round((len(ordered) - 1) * fraction)] if ordered else None
    bucket.update(coverage=_ratio(bucket["covered"], bucket["runs"]),
                  first_rate=_ratio(bucket["first"], bucket["ended"]),
                  intervention=_ratio(bucket["stopped"], bucket["runs"]),
                  waste_rate=_ratio(bucket["waste"], bucket["tokens"]))
    return bucket


def _period_groups(requests, runs, usage):
    groups = defaultdict(lambda: defaultdict(_bucket))
    for run in runs:
        room = groups[run["room_id"]]
        for bucket in (room[None], room[run["model"]]):
            _run(bucket, run, usage.get(run["id"]))
    for row in requests:
        if row["status"] not in ("completed", "failed", "cancelled"):
            continue
        if not row["execution_id"] and not row["had_retry"]:
            continue
        room = groups[row["room_id"]]
        for bucket in (room[None], room[row["delivery_model"]]):
            _request(bucket, row)
    return groups


def _host_usage(connection, runs, usage):
    """Attribute runs by their creation second, including runs without a request anchor."""
    current = dict(connection.execute("SELECT room_id,name FROM room_members WHERE role='host'"))
    times, names = defaultdict(list), defaultdict(list)
    changes = connection.execute("""SELECT e.room_id,e.at,m.name,json_extract(e.data,'$.role')='host' AS took
        FROM room_events e JOIN room_members m ON m.id=json_extract(e.data,'$.member_id')
        WHERE e.kind IN ('member.joined','member.changed') AND json_valid(e.data)
          AND (json_extract(e.data,'$.role')='host') <> (json_extract(e.data,'$.from_role') IS 'host')
        ORDER BY e.room_id,e.at,e.id""")
    for room, stamp, name, took in changes:
        if not names[room]:
            # A first recorded departure identifies the host before the event log began.
            names[room].append(name if not took else None)
        if not took and names[room][-1] != name:
            continue
        times[room].append(stamp)
        names[room].append(name if took else None)
    totals = defaultdict(_bucket)
    for run in runs:
        room = run["room_id"]
        host = current.get(room)
        if room in names:
            index = bisect_right(times[room], run["created_at"] * 1000 + 999)
            host = names[room][index]
        if host == run["name"]:
            _run(totals[room], run, usage.get(run["id"]))
    return totals


def room_performance(connection, requests, periods, bounds):
    """Return existing active rooms, using creation time for each execution and request cohort."""
    previous, start, end = bounds
    usage = {r["execution_id"]: r for r in connection.execute("""SELECT u.* FROM execution_usage u
        JOIN member_executions e ON e.id=u.execution_id WHERE e.created_at>=? AND e.created_at<?""", (previous, end))}
    before, current = [_period_groups((r for r in requests if left <= r["created_at"] < right), runs, usage)
                       for runs, left, right in zip(periods, bounds, bounds[1:])]
    hosts = _host_usage(connection, periods[1], usage)
    rows = []
    for room, title, folder in connection.execute("""SELECT r.id,r.title,f.name FROM rooms r
            LEFT JOIN room_folder_assignments a ON a.room_id=r.id LEFT JOIN topic_folders f ON f.id=a.folder_id"""):
        if room not in current:
            continue
        models = current[room]
        total = _finish(models.pop(None))
        total.update(room_id=room, title=title, folder=folder, models=[])
        old = _finish(before[room][None]) if room in before else {}
        total["previous"] = {key: old.get(key) for key in ("first_rate", "intervention", "waste_rate")}
        for model, bucket in models.items():
            item = _finish(bucket)
            token_share = _ratio(item["tokens"], total["tokens"])
            waste_share = _ratio(item["waste"], total["waste"])
            item.update(model=model, token_share=token_share, time_share=_ratio(item["seconds"], total["seconds"]),
                        waste_skew=_ratio(waste_share, token_share) if waste_share is not None else None)
            total["models"].append(item)
        total["models"].sort(key=lambda model: (-model["tokens"], model["model"]))
        host = hosts[room]
        total["host"] = dict(runs=host["runs"], token_share=_ratio(host["tokens"], total["tokens"]),
                             time_share=_ratio(host["seconds"], total["seconds"]))
        rows.append(total)
    return sorted(rows, key=lambda row: (-row["tokens"], row["room_id"]))
