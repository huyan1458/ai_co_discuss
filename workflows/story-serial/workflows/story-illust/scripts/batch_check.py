"""Batch worksheet, episode-scoped prompt archive, and pre-draw quota checks.

Enforces:
  1. Episode-scoped prompt section matching (path + SHA-256 frozen check,
     keeping nested ### subsections, rejecting cross-episode bleed).
  2. Strict 1-to-1 batch reconciliation: Section 四 selected == Section 五
     non-empty fact tables (required columns, >=4 rows) == Section 七 outputs.
  3. Contested-row user ruling verification and per-round pre-draw timestamp check.
"""
from datetime import datetime, timezone
import glob
import json
import os
import re

from md_tables import (
    ATX_HEADING_RE,
    is_canonical_illust_path,
    normalize_rel_path,
    parse_markdown_tables,
    read_utf8,
)
from room_verify import MSG_REF_RE, verify_user_ruling_chain

CONTESTED_CELL_RE = re.compile(r"待用户.*裁定|判废|必须改|未通过|不通过")
ROUND_NUM_RE = re.compile(r"(\d+)\s*轮")
ZERO_ROUND_RE = re.compile(r"基准图直通")
CANCELLED_MARK_RE = re.compile(r"^取消")
SELECTED_MARK_RE = re.compile(r"^[✓✔]")
UNSELECTED_VALUES = frozenset({"—", "-", "不选"})
FACT_ITEM_COLS = ("必须对的事", "核对项", "事实项", "内容")
TARGET_BULLET_RE = re.compile(r"^-\s*目标成图\s*[：:]\s*(\S+)\s*$")
RULING_BULLET_RE = re.compile(r"^-\s*终局裁定\s*[：:]\s*(.*?)\s*$")
BATCH_EP_RANGE_RE = re.compile(r"第(\d+)-(\d+)集_工作单\.md$")
CLASSIC_RANGE_RE = re.compile(r"^经典_第(\d+)-(\d+)集\.md$")
DRAW_LOG_REL = os.path.join("归档", "候选", "出图请求记录.jsonl")


def _collect_prompt_sections(prompt_dir):
    """Parse prompt files into {fname: [(sec_title, body_text)]}, keeping ### under ##."""
    by_file = {}
    for path in sorted(glob.glob(os.path.join(prompt_dir, "*.md"))):
        fname = os.path.basename(path)
        if fname in ("README.md", "基准图.md"):
            continue
        sections, cur_title, buf, in_dinggao = [], "", [], False
        for line in read_utf8(path).splitlines():
            match = ATX_HEADING_RE.match(line)
            if match:
                lvl, title = len(match.group(1)), match.group(2).strip()
                if lvl == 2:
                    if cur_title:
                        sections.append((cur_title, "\n".join(buf)))
                    in_dinggao = title.startswith("定稿")
                    cur_title, buf = ("" if in_dinggao else title), []
                    continue
                if lvl == 3 and in_dinggao:
                    if cur_title:
                        sections.append((cur_title, "\n".join(buf)))
                    cur_title, buf = title, []
                    continue
            if cur_title:
                buf.append(line)
        if cur_title:
            sections.append((cur_title, "\n".join(buf)))
        by_file[fname] = sections
    return by_file


def check_prompt_records(illust_root, entries, active_bases, frozen, errors):
    """Verify each entry has a scoped prompt section (requiring path+SHA match for frozen)."""
    by_file = _collect_prompt_sections(os.path.join(illust_root, "成图", "提示词"))
    for it in entries:
        stem = os.path.splitext(it["name"])[0]
        short = stem.split("_", 1)[-1].replace("01_", "").replace("_纪实", "")
        ep_num = it["ep_num"]
        ep_file = f"第{ep_num:02d}集.md"
        candidates = list(by_file.get(ep_file, []))
        is_frozen_unchanged = frozen.get(it["rel_path"]) == it["sha256"]
        if "_经典_" in stem:
            for fname, secs in by_file.items():
                cm = CLASSIC_RANGE_RE.match(fname)
                if cm and int(cm.group(1)) <= ep_num <= int(cm.group(2)):
                    candidates.extend(secs)
        matched_bodies = [
            body for title, body in candidates
            if (stem in title or (is_frozen_unchanged and short in title) or stem in body)
            and len(body.strip()) >= 20
        ]
        if not matched_bodies:
            errors.append(f"缺少归属本集的提示词留底小节（查 {ep_file}）：{it['rel_path']}")
            continue
        if not is_frozen_unchanged:
            joined = "\n".join(matched_bodies)
            for sh in it.get("active_shorts", []):
                b_info = active_bases.get(sh)
                if b_info and b_info["category"] != "目录参考":
                    b_name = os.path.basename(b_info["rel_path"])
                    if sh not in joined and b_name not in joined:
                        errors.append(f"{it['rel_path']} 新版提示词留底未体现现行参考「{sh}」（{b_name}）")


def scan_historical_batch_gaps(illust_root, max_ep, warnings):
    """Scan completed historical 批次/第*集_工作单.md for unticked fact-list cells."""
    total_lists, total_cells = 0, 0
    for path in sorted(glob.glob(os.path.join(illust_root, "批次", "第*集_工作单.md"))):
        bname = os.path.basename(path)
        ep_m = BATCH_EP_RANGE_RE.search(bname)
        if ep_m and int(ep_m.group(1)) > max_ep:
            continue
        parsed, _ = parse_markdown_tables(read_utf8(path), bname)
        b_lists, b_cells = 0, 0
        for tbl in parsed:
            if not {"自查", "评审"}.issubset(set(tbl["header"])):
                continue
            miss = sum(1 for r in tbl["rows"] for c in ("自查", "评审") if not r["cells"].get(c, "").strip())
            if miss:
                b_lists += 1
                b_cells += miss
        if b_lists:
            total_lists += b_lists
            total_cells += b_cells
            warnings.append(f"[历史工作单缺口] {bname}：{b_lists} 张事实清单共 {b_cells} 个空单元格未补录")
    return total_lists, total_cells


def _find_round_draw_epoch(illust_root, target_rel, round_num):
    """Locate earliest UTC epoch seconds for target_rel round_num from log or candidate PNGs."""
    log_path = os.path.join(illust_root, DRAW_LOG_REL)
    epochs = []
    if os.path.isfile(log_path):
        for raw_ln in read_utf8(log_path).splitlines():
            if not raw_ln.strip():
                continue
            try:
                rec = json.loads(raw_ln)
            except json.JSONDecodeError:
                continue
            if normalize_rel_path(rec.get("target", "")) == target_rel and rec.get("round") == round_num:
                try:
                    epochs.append(datetime.fromisoformat(rec["requested_at"]).timestamp())
                except (KeyError, ValueError):
                    pass
    stem = os.path.splitext(os.path.basename(target_rel))[0]
    cand_dir = os.path.join(illust_root, "归档", "候选")
    pattern = re.compile(rf"^{re.escape(stem)}_r{round_num}(?:[a-zA-Z_-]|\d*[-_.])", re.I)
    rework_pat = re.compile(rf"^{re.escape(stem)}_(?:v(\d+)_)?r(\d+)(?:[a-zA-Z_-]|\d*[-_.])", re.I)
    round_groups = {}
    if os.path.isdir(cand_dir):
        for fname in os.listdir(cand_dir):
            if not fname.lower().endswith(".png"):
                continue
            fpath = os.path.join(cand_dir, fname)
            if pattern.match(fname):
                epochs.append(os.path.getmtime(fpath))
            rm = rework_pat.match(fname)
            if rm:
                key = (int(rm.group(1) or 1), int(rm.group(2)))
                round_groups.setdefault(key, []).append(os.path.getmtime(fpath))
    if not epochs and round_groups:
        ordered = [min(times) for _, times in sorted(round_groups.items())]
        if 1 <= round_num <= len(ordered):
            epochs.append(ordered[round_num - 1])
    return min(epochs) if epochs else None


def verify_round_quota(target_rel, loc_label, rounds_text, run_ctx, require_strict):
    """Validate round count and pre-draw user authorizations (compatible with v*_r* rework names)."""
    errors, client, online = run_ctx["errors"], run_ctx["client"], run_ctx["online"]
    cleaned = (rounds_text or "").strip()
    if not cleaned:
        errors.append(f"{loc_label} 轮数栏为空")
        return
    if ZERO_ROUND_RE.search(cleaned):
        return
    nums = [int(x) for x in ROUND_NUM_RE.findall(cleaned)] or ([int(cleaned)] if cleaned.isdigit() else [])
    if not nums:
        errors.append(f"{loc_label} 无法识别轮数格式：{cleaned}")
        return
    total_rounds = max(nums)
    if total_rounds <= 2 or not require_strict:
        return
    auth_m = re.search(r"加轮授权\s*([^；;）)]+)", cleaned)
    auth_refs = [f"{r[0]}#{r[1]}" if r[0] else f"#{r[1]}" for r in MSG_REF_RE.findall(auth_m.group(1))] if auth_m else []
    if not auth_refs:
        errors.append(f"{loc_label} 共 {total_rounds} 轮（超过默认 2 轮），须登记用户「加轮授权 #用户号」")
        return
    if not online:
        return
    post_ids = [int(m[1]) for m in MSG_REF_RE.findall(cleaned[auth_m.end():])]
    for ref in dict.fromkeys(auth_refs):
        ok, msg = client.get_message(ref)
        if not ok or msg.get("source") != "user":
            errors.append(f"{loc_label} 加轮授权 {ref} 非用户消息或不可读")
            continue
        if post_ids and int(msg["id"]) >= max(post_ids):
            errors.append(f"{loc_label} 加轮授权 {ref} 不早于后续交审/选片记录 #{max(post_ids)}")


def _parse_fact_blocks(text, source_name, errors):
    """Parse Section 五 ### blocks, checking duplicate targets and RULING_BULLET_RE."""
    blocks, seen_targets, cur_h3 = {}, {}, ""
    in_fact_sec = False
    for lineno, line in enumerate(text.splitlines(), 1):
        match = ATX_HEADING_RE.match(line)
        if match:
            lvl, title = len(match.group(1)), match.group(2).strip()
            if lvl == 2:
                in_fact_sec, cur_h3 = ("事实清单" in title), ""
            elif lvl == 3 and in_fact_sec:
                if title in blocks:
                    errors.append(f"{source_name}:{lineno} 事实清单小节标题重复：{title}")
                cur_h3 = title
                code_m = re.search(r"\b(\d{2}-\d+)\b", title)
                blocks[cur_h3] = {"line": lineno, "target": "", "ruling": "", "code": code_m.group(1) if code_m else "", "tables": []}
            continue
        if not (in_fact_sec and cur_h3):
            continue
        t_m = TARGET_BULLET_RE.match(line.strip())
        if t_m:
            rel = normalize_rel_path(t_m.group(1))
            if not is_canonical_illust_path(rel):
                errors.append(f"{source_name}:{lineno} 目标成图路径非法：{rel}")
            elif rel in seen_targets:
                errors.append(f"{source_name}:{lineno} 事实清单目标成图重复：{rel}（前见第 {seen_targets[rel]} 行）")
            seen_targets[rel] = lineno
            blocks[cur_h3]["target"] = rel
        r_m = RULING_BULLET_RE.match(line.strip())
        if r_m and r_m.group(1):
            blocks[cur_h3]["ruling"] = r_m.group(1)
    return blocks


def _reconcile_batch_sets(bname, parsed, fact_blocks, errors):
    """Reconcile Section 四 selected, Section 五 fact tables, and Section 七 outputs."""
    selected, delivered = {}, {}
    for tbl in parsed:
        h2 = tbl.get("h2", "")
        if "选点" in h2 and "用户" in tbl["header"]:
            for row in tbl["rows"]:
                ln, u_val = row["line"], row["cells"].get("用户", "").strip()
                if u_val in UNSELECTED_VALUES:
                    continue
                if CANCELLED_MARK_RE.search(u_val):
                    if not MSG_REF_RE.search(u_val):
                        errors.append(f"{bname}:{ln} 用户取消选点须注明 #决定号：{u_val}")
                    continue
                if not SELECTED_MARK_RE.search(u_val):
                    errors.append(f"{bname}:{ln} 选点「用户」列状态无法识别（须为 ✓/—/取消#号）：{u_val or '空'}")
                    continue
                tgt = normalize_rel_path(row["cells"].get("目标成图", ""))
                if not is_canonical_illust_path(tgt):
                    errors.append(f"{bname}:{ln} 已勾选选点缺少规范「目标成图」路径")
                elif tgt in selected:
                    errors.append(f"{bname}:{ln} 选点表重复勾选同一目标成图：{tgt}（前见第 {selected[tgt]} 行）")
                else:
                    selected[tgt] = ln
        elif "事实清单" in h2 and {"自查", "评审"}.issubset(set(tbl["header"])):
            h3 = tbl.get("h3", "")
            if h3 in fact_blocks:
                fact_blocks[h3]["tables"].append(tbl)
            else:
                errors.append(f"{bname}:{tbl['line']} 事实表缺少所属 ### 逐图小节标题")
        elif "收尾" in h2 and "成图" in tbl["header"]:
            for row in tbl["rows"]:
                ln, tgt = row["line"], normalize_rel_path(row["cells"].get("成图", ""))
                if not is_canonical_illust_path(tgt):
                    errors.append(f"{bname}:{ln} 收尾表成图路径非法：{tgt or '空'}")
                elif tgt in delivered:
                    errors.append(f"{bname}:{ln} 收尾表重复登记成图：{tgt}（前见第 {delivered[tgt]['line']} 行）")
                else:
                    delivered[tgt] = row
    fact_targets = {info["target"] for info in fact_blocks.values() if info["target"]}
    if not fact_blocks:
        errors.append(f"{bname} 缺少逐图事实清单小节")
    for h3, info in fact_blocks.items():
        if not info["target"]:
            errors.append(f"{bname}:{info['line']}（{h3}）缺少「- 目标成图：成图/xxx.png」")
    if set(selected) != fact_targets or fact_targets != set(delivered):
        errors.append(
            f"{bname} 集合对账不一致：选点 {len(selected)} 张 vs 清单 {len(fact_targets)} 张 vs 收尾 {len(delivered)} 张"
        )
    return delivered


def _verify_fact_tables_and_rulings(bname, fact_blocks, delivered, sha_map, run_ctx):
    """Verify every fact block has required columns, >=4 rows, filled cells, and rulings."""
    errors, client, online = run_ctx["errors"], run_ctx["client"], run_ctx["online"]
    for h3, info in fact_blocks.items():
        if len(info["tables"]) != 1 or len(info["tables"][0]["rows"]) < 4:
            errors.append(f"{bname}:{info['line']}（{h3}）必须包含唯一一张非空事实表（至少 4 行固定核对项）")
            continue
        tbl = info["tables"][0]
        item_col = next((c for c in FACT_ITEM_COLS if c in tbl["header"]), "")
        if not item_col or not {"出处", "自查", "评审"}.issubset(set(tbl["header"])):
            errors.append(f"{bname}:{tbl['line']}（{h3}）事实表缺少必需列（须含 必须对的事/核对项、出处、自查、评审）")
            continue
        contested_rows = []
        for row in tbl["rows"]:
            ln, cells = row["line"], row["cells"]
            if any(not cells.get(c, "").strip() for c in (item_col, "出处", "自查", "评审")):
                errors.append(f"{bname}:{ln}（{h3}）事实/出处/自查/评审存在空单元格")
            elif CONTESTED_CELL_RE.search(cells["评审"]):
                contested_rows.append(ln)
        raw_ruling = info.get("ruling", "").strip()
        ruling = "" if raw_ruling in ("无", "—", "-") else raw_ruling
        if contested_rows and not ruling:
            errors.append(f"{bname}:{contested_rows[0]}（{h3}）含异议/判废记录，缺少有效「- 终局裁定：」")
        elif ruling and online and info["target"] in sha_map:
            tgt = info["target"]
            stem = os.path.splitext(os.path.basename(tgt))[0]
            aliases = [a for a in (tgt, os.path.basename(tgt), stem, stem.split("_", 1)[-1], info["code"]) if a]
            ok, err, _ = verify_user_ruling_chain(client, ruling, aliases, sha_map[tgt])
            if not ok:
                errors.append(f"{bname}:{contested_rows[0] if contested_rows else info['line']}（{h3}）用户终局裁定核验未过：{err}")
        elif ruling and not online and "->" not in ruling:
            errors.append(f"{bname}:{info['line']}（{h3}）终局裁定格式非法：{ruling}")
    for tgt, row in delivered.items():
        verify_round_quota(tgt, f"{bname}:{row['line']} {tgt}", row["cells"].get("用了几轮", ""), run_ctx, True)


def collect_batch_targets_and_check(illust_root, batch_files, sha_map, run_ctx):
    """Validate batch worksheets and return the exact set of batch target paths."""
    errors = run_ctx["errors"]
    all_targets = set()
    for rel_or_abs in batch_files:
        full_path = rel_or_abs if os.path.isabs(rel_or_abs) else os.path.join(illust_root, rel_or_abs)
        bname = os.path.basename(full_path)
        if not os.path.isfile(full_path):
            errors.append(f"找不到工作单：{rel_or_abs}")
            continue
        text = read_utf8(full_path)
        parsed, parse_errs = parse_markdown_tables(text, bname)
        errors.extend(parse_errs)
        fact_blocks = _parse_fact_blocks(text, bname, errors)
        delivered = _reconcile_batch_sets(bname, parsed, fact_blocks, errors)
        _verify_fact_tables_and_rulings(bname, fact_blocks, delivered, sha_map, run_ctx)
        for tgt in delivered:
            if tgt not in sha_map:
                errors.append(f"{bname} 收尾成图未登记进视觉设定表插图索引：{tgt}")
            all_targets.add(tgt)
    return all_targets
