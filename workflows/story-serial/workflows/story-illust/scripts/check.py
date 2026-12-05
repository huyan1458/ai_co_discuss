"""Strict v2 completion, continuity, and receipt verifier for story-illust.

Mutually exclusive modes (one required):
  --batch FILE [...]    Scoped batch delivery verification (selected == fact
                        tables == settled outputs, rulings, rounds, & touched groups).
  --image 成图/x.png    Scoped single-image rework verification.
  --inventory-only      Full-book stock, anchor, and continuity audit.
"""
import argparse
import glob
import hashlib
import json
import os
import re
import sys

from batch_check import (
    check_prompt_records,
    collect_batch_targets_and_check,
    scan_historical_batch_gaps,
    verify_round_quota,
)
from md_tables import (
    ANCHOR_LINE_RE,
    EPISODE_NUM_RE,
    FIXED_VIEW_CATEGORIES,
    GROUP_LEVELS,
    INDEX_FILE,
    PLACE_SPLIT_RE,
    SPATIAL_CATEGORIES,
    TOKEN_SPLIT_RE,
    compute_group_digest,
    find_section_tables,
    is_canonical_illust_path,
    normalize_rel_path,
    parse_baselines_table,
    parse_markdown_tables,
    read_utf8,
    scan_chapter_story_order,
    sha256_file,
)
from room_verify import MSG_REF_RE, RoomClient, verify_reviewer_receipt, verify_user_ruling_chain

LEGACY_BASELINE_FILE = "存量基线_v1.json"
PLACE_SHEET_REL = os.path.join("归档", "候选", "场景巡检")
MANIFEST_FILE = "巡检清单_v2.json"
PLACEHOLDER_RE = re.compile(r"见工作单|见提示词|待补|待填|TODO|同上")
INVALID_SIGNOFF_RE = re.compile(r"自审|自查|主持人|待审|待签收|待复核|必须改|未审")
SHA256_FULL_RE = re.compile(r"^[0-9a-f]{64}$")
ANCHOR_META_RE = re.compile(
    r"存量基线锚点\s*[：:]\s*work=(?P<work>[^|\s]+)\s*\|\s*version=(?P<ver>[^|\s]+)"
    r"\s*\|\s*count=(?P<cnt>\d+)\s*\|\s*manifest_sha256=(?P<sha>[0-9a-f]{64})"
    r"\s*\|\s*迁移回执=(?P<msg>(?:[0-9a-f]{8,20})?#\d+)"
)
SEAT_PASS_RE = {
    "rev_codex": re.compile(r"(?<!异议)事实\s*((?:[0-9a-f]{8,20})?#\d+)"),
    "rev_gemini": re.compile(r"(?<!异议)真实感\s*((?:[0-9a-f]{8,20})?#\d+)"),
    "rev_cont": re.compile(r"(?<!异议)连贯\s*((?:[0-9a-f]{8,20})?#\d+)"),
}
SEAT_CONTEST_PREFIX = {"rev_codex": "事实异议", "rev_gemini": "真实感异议", "rev_cont": "连贯异议"}


def load_and_verify_frozen_baseline(illust_root, setting_text, client, online, errors):
    """Verify 存量基线_v1.json internal digest AND independent external room anchor."""
    path = os.path.join(illust_root, LEGACY_BASELINE_FILE)
    if not os.path.isfile(path):
        return {}, "无存量基线"
    try:
        data = json.loads(read_utf8(path))
    except json.JSONDecodeError as exc:
        errors.append(f"{LEGACY_BASELINE_FILE} JSON 解析失败：{exc}")
        return {}, "存量基线损坏"
    images = data.get("images") or {}
    canonical = json.dumps(images, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    calc_sha = hashlib.sha256(canonical).hexdigest()
    if data.get("manifest_sha256") != calc_sha or data.get("count") != len(images):
        errors.append(f"{LEGACY_BASELINE_FILE} 内部张数或总摘要自检不一致")
        return {}, "内部摘要不符"
    anc_m = ANCHOR_META_RE.search(setting_text)
    if not anc_m:
        errors.append(f"{INDEX_FILE} 缺少独立「存量基线锚点：work=...|version=...|count=...|manifest_sha256=...|迁移回执=#号」声明")
        return images, "缺独立锚点声明"
    if (
        data.get("work_id") != anc_m.group("work")
        or data.get("version") != anc_m.group("ver")
        or len(images) != int(anc_m.group("cnt"))
        or calc_sha != anc_m.group("sha")
    ):
        errors.append(f"{LEGACY_BASELINE_FILE} 与 {INDEX_FILE} 登记的存量基线锚点不一致（疑似整文件被替换）")
        return {}, "与设定表锚点不符"
    if not online:
        return images, f"存量内部与设定表锚点一致（离线未核迁移回执 {anc_m.group('msg')}）"
    ok_m, msg_data = client.get_message(anc_m.group("msg"))
    if not ok_m:
        errors.append(f"存量基线迁移回执 {anc_m.group('msg')} 不可读：{msg_data}")
        return images, "房间迁移回执不可读"
    ok_r, ros = client.get_roster(msg_data.get("room_id", ""))
    author = msg_data.get("author", "")
    is_indep = msg_data.get("source") == "user" or (ok_r and (ros["members"].get(author) or {}).get("role") == "member")
    m_text = msg_data.get("text", "")
    if not is_indep or calc_sha not in m_text or str(len(images)) not in m_text:
        errors.append(f"存量基线迁移回执 {anc_m.group('msg')} 须由非主持人独立成员或用户确认张数（{len(images)}）与完整摘要")
        return images, "房间迁移回执不符"
    return images, f"存量基线已与独立迁移回执 {anc_m.group('msg')} 交叉核验一致"


def _is_direct_user_selection(receipt_text):
    """Return True when receipt_text is a direct user pick from a host proposal (no post-review needed)."""
    return (
        "免审授权" in receipt_text
        or ("提案" in receipt_text and "选定" in receipt_text and "异议" not in receipt_text)
    )


def _verify_v2_image_receipt(entry, receipt_text, ctx):
    """Validate a v2 single-image 审签回执: direct user pick OR all 3 designated seats."""
    errors, client, online = ctx["errors"], ctx["client"], ctx["online"]
    rel_p, live_sha = entry["rel_path"], entry["sha256"]
    if INVALID_SIGNOFF_RE.search(receipt_text):
        errors.append(f"{rel_p} 审签回执含无效状态：{receipt_text}")
        return
    aliases = [rel_p, entry["name"], os.path.splitext(entry["name"])[0]]
    if _is_direct_user_selection(receipt_text):
        if online:
            ok, err, _ = verify_user_ruling_chain(client, receipt_text, aliases, live_sha)
            if not ok:
                errors.append(f"{rel_p} 用户直选链核验失败：{err}")
        return
    authors = set()
    for seat_key, pass_re in SEAT_PASS_RE.items():
        c_prefix = SEAT_CONTEST_PREFIX[seat_key]
        if c_prefix in receipt_text:
            sub = receipt_text[receipt_text.index(c_prefix):]
            if online:
                ok, err, rev_author = verify_user_ruling_chain(client, sub, aliases, live_sha)
                if not ok:
                    errors.append(f"{rel_p} {seat_key} 异议留存核验未过：{err}")
                elif rev_author:
                    authors.add(rev_author)
            continue
        p_match = pass_re.search(receipt_text)
        if not p_match:
            errors.append(f"{rel_p} v2 单图签收缺少席位 {seat_key} 回执或异议留存链：{receipt_text}")
            return
        if online:
            ok, err, author = verify_reviewer_receipt(client, p_match.group(1), rel_p, live_sha, seat_key)
            if not ok:
                errors.append(f"{rel_p} {seat_key} 回执核验未过：{err}")
            elif author:
                authors.add(author)
    if online and len(authors) < 3:
        errors.append(f"{rel_p} 三席独立审图身份不足 3 位不同成员（实核 {sorted(authors)}）")


def _validate_index_row(row_idx, row, active_bases, order_map, ctx):
    """Validate one row from 六、插图索引 and return item dict or None."""
    errors, ln, cells = ctx["errors"], row["line"], row["cells"]
    rel_p = normalize_rel_path(cells["成图"])
    abs_p = os.path.join(ctx["root"], rel_p)
    if not os.path.isfile(abs_p):
        errors.append(f"{INDEX_FILE}:{ln} 成图文件不存在：{rel_p}")
        return None
    live_sha = sha256_file(abs_p)
    rec_sha = cells["成图SHA256"].strip("`").strip().lower()
    if not SHA256_FULL_RE.match(rec_sha) or rec_sha != live_sha:
        errors.append(f"{INDEX_FILE}:{ln} {rel_p} 成图SHA256不匹配")
    for col in ("地点", "人物", "用的基准图", "现行基准简称", "轮数", "状态"):
        val = cells[col].strip()
        if not val or PLACEHOLDER_RE.search(val):
            errors.append(f"{INDEX_FILE}:{ln} {rel_p}「{col}」未填实：{val or '空'}")
    shorts = [t.strip() for t in TOKEN_SPLIT_RE.split(cells["现行基准简称"]) if t.strip() and t.strip() != "—"]
    for sh in shorts:
        if sh not in active_bases:
            errors.append(f"{INDEX_FILE}:{ln} {rel_p} 引用了非现行或未知基准简称：{sh}")
    ep_m = EPISODE_NUM_RE.search(cells["集"])
    ep_num = int(ep_m.group(1)) if ep_m else 9999
    anc_m = ANCHOR_LINE_RE.search(cells["锚句（行号）"])
    ch_pos = order_map.get(rel_p)
    if ch_pos and ch_pos["ep"] != ep_num:
        errors.append(f"{INDEX_FILE}:{ln} {rel_p} 索引集号 {ep_num} 与正文 {ch_pos['chapter']} 不一致")
    sort_key = (ch_pos["ep"], ch_pos["line"], ch_pos["seq"], row_idx) if ch_pos else (ep_num, int(anc_m.group(1)) if anc_m else 999999, 999, row_idx)
    place = cells["地点"].strip()
    return {
        "line": ln,
        "rel_path": rel_p,
        "abs_path": abs_p,
        "name": os.path.basename(rel_p),
        "sha256": live_sha,
        "ep_num": ep_num,
        "sort_key": sort_key,
        "place": place,
        "group": PLACE_SPLIT_RE.split(place)[0].strip(),
        "sub_place": place.split("·", 1)[1].strip() if "·" in place else "",
        "active_shorts": shorts,
        "rounds": cells["轮数"].strip(),
        "status": cells["状态"].strip(),
        "receipt": cells["审签回执"].strip(),
    }


def _parse_index_table(idx_tbl, active_bases, order_map, ctx):
    """Parse 六、插图索引 rows and return sorted entries."""
    errors = ctx["errors"]
    required = {"集", "锚句（行号）", "成图", "地点", "人物", "用的基准图", "现行基准简称", "轮数", "状态", "成图SHA256", "审签回执"}
    if not required.issubset(set(idx_tbl["header"])):
        errors.append(f"{INDEX_FILE}:{idx_tbl['line']} 插图索引缺少列：{', '.join(sorted(required - set(idx_tbl['header'])))}")
        return []
    entries, seen = [], set()
    for row_idx, row in enumerate(idx_tbl["rows"]):
        rel_p = normalize_rel_path(row["cells"]["成图"])
        if not is_canonical_illust_path(rel_p) or rel_p in seen:
            errors.append(f"{INDEX_FILE}:{row['line']} 成图路径非法或重复：{rel_p}")
            continue
        seen.add(rel_p)
        item = _validate_index_row(row_idx, row, active_bases, order_map, ctx)
        if item:
            entries.append(item)
    entries.sort(key=lambda it: it["sort_key"])
    return entries


def _verify_scoped_entries(entries, ctx):
    """Verify receipts and round quotas on entries within ctx['scope_images']."""
    errors, frozen = ctx["errors"], ctx["frozen"]
    frozen_hits = 0
    for item in entries:
        rel_p = item["rel_path"]
        in_scope = ctx["scope_images"] is None or rel_p in ctx["scope_images"]
        is_frozen_match = frozen.get(rel_p) == item["sha256"]
        if in_scope:
            verify_round_quota(rel_p, f"{INDEX_FILE}:{item['line']} {rel_p}", item["rounds"], ctx, not is_frozen_match)
        if item["receipt"] == "存量基线":
            if rel_p in ctx["explicit_images"]:
                errors.append(f"{rel_p} 单图返修交付必须提供本次 v2 独立审签回执，禁沿用存量基线")
            elif not is_frozen_match:
                errors.append(f"{rel_p} 不在存量基线中或字节已变更，必须走 v2 三审签收")
            else:
                frozen_hits += 1
        elif in_scope:
            _verify_v2_image_receipt(item, item["receipt"], ctx)
    return frozen_hits


def _check_group_row(group_name, items, rec, active_bases, ctx):
    """Validate one recurring group's 3-level master rule, sheet_sha256, and receipt."""
    errors, root, manifest = ctx["errors"], ctx["root"], ctx["manifest"]
    level = rec.get("级别", "").strip()
    if level not in GROUP_LEVELS:
        errors.append(f"「{group_name}」级别非法：{level}")
        return
    if level in ("同室多机位", "院落全景"):
        subs = {}
        for it in items:
            if it["sub_place"]:
                subs[it["sub_place"]] = subs.get(it["sub_place"], 0) + 1
        for sub_n, cnt in subs.items():
            if cnt >= 2:
                errors.append(f"{level}组「{group_name}」子机位「{sub_n}」重复 {cnt} 次，须拆出固定机位组")
    raw_m = rec.get("指定空间母版", "").strip()
    pure_close = raw_m == "无（纯局部特写）"
    m_shorts = [] if pure_close else [t.strip() for t in TOKEN_SPLIT_RE.split(raw_m) if t.strip()]
    if not pure_close and not m_shorts:
        errors.append(f"「{group_name}」未指定空间母版")
        return
    if level == "固定机位" and not pure_close:
        if not any(active_bases.get(s, {}).get("category") in FIXED_VIEW_CATEGORIES for s in m_shorts):
            errors.append(f"固定机位组「{group_name}」须绑定平视母版或场景实景，不能仅用户型图顶替")
    master_tuples = []
    for sh in m_shorts:
        b_info = active_bases.get(sh)
        if not b_info or b_info["category"] not in SPATIAL_CATEGORIES:
            errors.append(f"「{group_name}」母版「{sh}」非现行空间类基准图")
            return
        master_tuples.append((sh, b_info["rel_path"], sha256_file(b_info["abs_path"])))
    live_sha = compute_group_digest(group_name, level, master_tuples, [(it["rel_path"], it["sha256"]) for it in items])
    safe_name = re.sub(r'[\\/:*?"<>|\s]+', "_", group_name)
    sheet_path = os.path.join(root, PLACE_SHEET_REL, f"场景_{safe_name}.png")
    m_entry = manifest.get(group_name)
    if not os.path.isfile(sheet_path) or not m_entry:
        errors.append(f"「{group_name}」缺少巡检卡或巡检清单条目（请重跑 contact.py by-place）")
    elif m_entry.get("group_sha256") != live_sha or sha256_file(sheet_path) != m_entry.get("sheet_sha256"):
        errors.append(f"「{group_name}」巡检卡字节或清单摘要与当前母版/成图不一致（请重跑 contact.py by-place）")
    rec_sha = rec.get("组SHA256", "").strip("`").strip().lower()
    if rec.get("张数", "").strip() != str(len(items)) or rec_sha != live_sha:
        errors.append(f"「{group_name}」表载张数/组SHA256已过期（现 {len(items)} 张 {live_sha[:12]}）")
        return
    _verify_group_signoff(group_name, live_sha, rec.get("审图·连贯签收", "").strip(), ctx)


def _verify_group_signoff(group_name, live_sha, verdict, ctx):
    """Verify 七、常驻场景连贯签收 verdict string and online room message."""
    errors, client, online = ctx["errors"], ctx["client"], ctx["online"]
    if not verdict or INVALID_SIGNOFF_RE.search(verdict):
        errors.append(f"「{group_name}」缺少有效独立 审图·连贯 签收（当前：{verdict or '空'}）")
        return
    if "异议" in verdict and "裁定留存" in verdict:
        if not verdict.startswith("连贯异议"):
            errors.append(f"「{group_name}」常驻组异议裁定留存须以「连贯异议#审图号->...」开头：{verdict}")
            return
        if online:
            ok, err, _ = verify_user_ruling_chain(client, verdict, [group_name], live_sha)
            if not ok:
                errors.append(f"「{group_name}」异议裁定留存核验未过：{err}")
        return
    if "用户直选" in verdict or ("用户" in verdict and "选定" in verdict):
        refs = MSG_REF_RE.findall(verdict)
        if not refs:
            errors.append(f"「{group_name}」用户直选签收须注明用户决定 #消息号：{verdict}")
            return
        if online:
            last_r = refs[-1]
            u_ref = f"{last_r[0]}#{last_r[1]}" if last_r[0] else f"#{last_r[1]}"
            ok_u, u_msg = client.get_message(u_ref)
            if not ok_u or u_msg.get("source") != "user":
                errors.append(f"「{group_name}」用户直选决定 {u_ref} 非用户消息或不可读")
        return
    ref_m = MSG_REF_RE.search(verdict)
    if not ref_m or "通过" not in verdict:
        errors.append(f"「{group_name}」签收须含 #消息号 与 通过：{verdict}")
        return
    if online:
        ref_str = f"{ref_m.group(1)}#{ref_m.group(2)}" if ref_m.group(1) else f"#{ref_m.group(2)}"
        ok, err, _ = verify_reviewer_receipt(client, ref_str, group_name, live_sha, "rev_cont")
        if not ok:
            errors.append(f"「{group_name}」在线核验审图·连贯回执失败：{err}")


def check_spatial_groups(entries, sig_tables, active_bases, target_groups, ctx):
    """Check recurring (>=2) spatial groups in target_groups (or all when None)."""
    errors = ctx["errors"]
    if not sig_tables:
        errors.append(f"{INDEX_FILE} 缺少「七、常驻场景连贯签收」表格")
        return 0, 0
    sig_map = {r["cells"].get("空间机位组", "").strip(): r["cells"] for r in sig_tables[0]["rows"]}
    groups = {}
    for it in entries:
        groups.setdefault(it["group"], []).append(it)
    recurring = {g: items for g, items in sorted(groups.items()) if len(items) >= 2}
    checked = 0
    for g_name, items in recurring.items():
        if target_groups is not None and g_name not in target_groups:
            continue
        checked += 1
        rec = sig_map.get(g_name)
        if not rec:
            errors.append(f"常驻场景连贯签收表缺少「{g_name}」（{len(items)} 张）")
            continue
        _check_group_row(g_name, items, rec, active_bases, ctx)
    return len(recurring), checked


def _check_stock_and_links(illust_root, entries, order_map, ctx):
    """Verify disk PNG set == indexed set, status != 待复核, and chapter links."""
    errors, warnings = ctx["errors"], ctx["warnings"]
    disk_rels = sorted(
        os.path.relpath(p, illust_root).replace("\\", "/")
        for p in glob.glob(os.path.join(illust_root, "成图", "*.png"))
    )
    indexed_rels = {it["rel_path"] for it in entries}
    for rel_p in disk_rels:
        if rel_p not in indexed_rels:
            errors.append(f"现行成图未登记进插图索引：{rel_p}")
    for it in entries:
        in_scope = ctx["scope_images"] is None or it["rel_path"] in ctx["scope_images"]
        if "待复核" in it["status"] and in_scope:
            (warnings if ctx["inventory_only"] else errors).append(f"成图状态为「待复核」：{it['rel_path']}")
        if it["rel_path"] not in order_map and in_scope:
            msg = f"正文未挂接插图链接：{it['rel_path']}"
            (warnings if ctx["inventory_only"] else errors).append(msg)
    return disk_rels


def _build_arg_parser():
    """Build CLI argument parser with mutually exclusive mode and online/offline flags."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("root", help="作品文件夹下的 插图/ 目录")
    mode_grp = parser.add_mutually_exclusive_group(required=True)
    mode_grp.add_argument("--batch", nargs="+", default=[], help="批次交付模式（仅验本批及关联常驻组）")
    mode_grp.add_argument("--image", nargs="+", default=[], help="单图返修交付模式（仅验目标单图及关联组）")
    mode_grp.add_argument("--inventory-only", action="store_true", help="全书库存与常驻组总检模式")
    net_grp = parser.add_mutually_exclusive_group()
    net_grp.add_argument("--verify-room", action="store_true", help="强制在线核验房间原回执")
    net_grp.add_argument("--offline", action="store_true", help="纯离线格式与摘要检查（不代表正式签收通过）")
    parser.add_argument("--access-file", default="", help="可选：显式指定房间执行凭据路径")
    parser.add_argument("--room", default="", help="裸 #消息号所属的房间 ID，显式房间前缀优先")
    parser.add_argument("--sync", action="store_true", help="检查前自动同步巡检卡、巡检清单与设定表组摘要（仅补文书，不代签）")
    return parser


def _sync_spatial_outputs(illust_root, md_path, parsed, active_bases, entries, target_groups):
    """Regenerate canonical place sheets and sync Section 7 counts/digests in-place."""
    from contact import by_place

    by_place(illust_root)
    sig_tables = find_section_tables(parsed, "常驻场景连贯签收")
    if not sig_tables:
        return
    groups = {}
    for it in entries:
        groups.setdefault(it["group"], []).append(it)
    lines = read_utf8(md_path).splitlines(keepends=True)
    changed = False
    for row in sig_tables[0]["rows"]:
        g_name = row["cells"].get("空间机位组", "").strip()
        if not g_name or (target_groups is not None and g_name not in target_groups):
            continue
        items = groups.get(g_name) or []
        if len(items) < 2:
            continue
        level = row["cells"].get("级别", "").strip()
        raw_m = row["cells"].get("指定空间母版", "").strip()
        pure_close = raw_m == "无（纯局部特写）"
        m_shorts = [] if pure_close else [t.strip() for t in TOKEN_SPLIT_RE.split(raw_m) if t.strip()]
        master_tuples = []
        for sh in m_shorts:
            b_info = active_bases.get(sh)
            if b_info and b_info["category"] in SPATIAL_CATEGORIES:
                master_tuples.append((sh, b_info["rel_path"], sha256_file(b_info["abs_path"])))
        live_sha = compute_group_digest(g_name, level, master_tuples, [(it["rel_path"], it["sha256"]) for it in items])
        old_sha = row["cells"].get("组SHA256", "").strip("`").strip().lower()
        old_cnt = row["cells"].get("张数", "").strip()
        if old_sha != live_sha or old_cnt != str(len(items)):
            idx = row["line"] - 1
            if 0 <= idx < len(lines):
                parts = lines[idx].split("|")
                if len(parts) >= 7:
                    parts[4] = f" {len(items)} "
                    parts[5] = f" `{live_sha}` "
                    lines[idx] = "|".join(parts)
                    changed = True
    if changed:
        with open(md_path, "w", encoding="utf-8") as fh:
            fh.writelines(lines)
        print("自动同步：已更新巡检卡、巡检清单与设定表第七节张数/组SHA256")


def _load_manifest_groups(illust_root):
    """Load groups dict from 归档/候选/场景巡检/巡检清单_v2.json if valid."""
    m_path = os.path.join(illust_root, PLACE_SHEET_REL, MANIFEST_FILE)
    if not os.path.isfile(m_path):
        return {}
    try:
        return (json.loads(read_utf8(m_path)) or {}).get("groups") or {}
    except json.JSONDecodeError:
        return {}


def _prepare_check_env(args, setting_text):
    """Build run context, parse setting tables, and verify frozen baseline."""
    errors, warnings = [], []
    client = RoomClient(args.access_file, evidence_root=args.root, default_room=args.room)
    delivery_mode = bool(args.batch or args.image)
    online = not args.offline and (args.verify_room or client.is_configured())
    if (args.verify_room or (delivery_mode and not args.offline)) and not client.is_configured():
        errors.append("正式交付或 --verify-room 需要有效房间凭据（DISCUSS_ACCESS_FILE 或 --access-file）")
        online = False
    frozen, anchor_status = load_and_verify_frozen_baseline(args.root, setting_text, client, online, errors)
    parsed, parse_errs = parse_markdown_tables(setting_text, INDEX_FILE)
    all_bases, base_errs = parse_baselines_table(args.root, parsed)
    order_map, ch_errs = scan_chapter_story_order(args.root)
    errors.extend(parse_errs + base_errs + ch_errs)
    explicit_imgs = {normalize_rel_path(p) for p in args.image}
    for p in explicit_imgs:
        if not is_canonical_illust_path(p):
            errors.append(f"--image 参数须为 成图/<文件名>.png：{p}")
    ctx = {
        "root": args.root,
        "errors": errors,
        "warnings": warnings,
        "client": client,
        "online": online,
        "delivery_mode": delivery_mode,
        "anchor_status": anchor_status,
        "frozen": frozen,
        "manifest": _load_manifest_groups(args.root),
        "explicit_images": explicit_imgs,
        "scope_images": set(explicit_imgs) if explicit_imgs else None,
        "inventory_only": bool(args.inventory_only),
    }
    active_bases = {k: v for k, v in all_bases.items() if v["status"] == "现行"}
    return ctx, parsed, active_bases, order_map


def main():
    """Run requested v2 checks with scoped validation and distinct exit semantics."""
    args = _build_arg_parser().parse_args()
    md_path = os.path.join(args.root, INDEX_FILE)
    if not os.path.isfile(md_path):
        print(f"没过：找不到 {md_path}")
        sys.exit(1)
    ctx, parsed, active_bases, order_map = _prepare_check_env(args, read_utf8(md_path))
    errors, warnings = ctx["errors"], ctx["warnings"]
    idx_tables = find_section_tables(parsed, "插图索引")
    entries = _parse_index_table(idx_tables[0], active_bases, order_map, ctx) if idx_tables else []
    if not idx_tables:
        errors.append(f"{INDEX_FILE} 缺少「六、插图索引」表格")
    sha_map = {it["rel_path"]: it["sha256"] for it in entries}
    for p in ctx["explicit_images"]:
        if p not in sha_map:
            errors.append(f"--image 指定的成图不在插图索引中：{p}")
    if args.batch:
        ctx["scope_images"] = collect_batch_targets_and_check(args.root, args.batch, sha_map, ctx)
    frozen_hits = _verify_scoped_entries(entries, ctx)
    disk_rels = _check_stock_and_links(args.root, entries, order_map, ctx)
    scoped_list = [it for it in entries if ctx["scope_images"] is None or it["rel_path"] in ctx["scope_images"]]
    t_groups = {it["group"] for it in scoped_list} if ctx["scope_images"] is not None else None
    if args.sync and not args.inventory_only:
        _sync_spatial_outputs(args.root, md_path, parsed, active_bases, entries, t_groups)
        parsed, _ = parse_markdown_tables(read_utf8(md_path), INDEX_FILE)
        ctx["manifest"] = _load_manifest_groups(args.root)
    check_prompt_records(args.root, scoped_list, active_bases, ctx["frozen"], errors)
    if args.inventory_only:
        scan_historical_batch_gaps(args.root, max((it["ep_num"] for it in entries), default=0), warnings)
    total_rec, checked_rec = check_spatial_groups(entries, find_section_tables(parsed, "常驻场景连贯签收"), active_bases, t_groups, ctx)
    mode_tag = "在线核验原回执" if ctx["online"] else "离线模式：未核验房间原件"
    print(
        f"[{mode_tag} | {ctx['anchor_status']}] 盘上成图 {len(disk_rels)} 张，索引 {len(entries)} 行"
        f"（本次核验范围 {len(scoped_list)} 张，存量未变 {frozen_hits} 张），常驻组核验 {checked_rec}/{total_rec} 个"
    )
    for w_line in warnings:
        print("提醒：" + w_line)
    for e_line in errors:
        print("没过：" + e_line)
    if errors:
        print(f"没过 {len(errors)} 项，补齐以后再报完成")
        sys.exit(1)
    if args.offline and ctx["delivery_mode"]:
        print("本地格式与摘要检查正常（离线模式未核验房间原回执，不能充当正式签收放行，返回 2）")
        sys.exit(2)
    print("正式签收核验通过" if ctx["online"] else "离线库存与格式检查正常（未核验房间原回执）")
    sys.exit(0)


if __name__ == "__main__":
    main()
