"""Build review comparison sheets, batch overviews, and v2 spatial continuity sheets.

Subcommands:
  compare:  side-by-side sheet of target image, active spatial/character/prop
            baselines, story-order preceding shots, and rework linkage shots.
  overview: thumbnail grid of PNG files in a directory.
  by-place: reconcile index/disk/chapter stock, stage all v2 group sheets and
            byte-locked manifest, atomically publish, and clean retired cards.
"""
import argparse
import glob
import json
import os
import re
import shutil

from PIL import Image, ImageDraw, ImageFont, ImageOps

from md_tables import (
    ANCHOR_LINE_RE,
    EPISODE_NUM_RE,
    FIXED_VIEW_CATEGORIES,
    GROUP_LEVELS,
    INDEX_FILE,
    PAREN_SPLIT_RE,
    PERSON_CATEGORIES,
    PLACE_SPLIT_RE,
    SPATIAL_CATEGORIES,
    TOKEN_SPLIT_RE,
    compute_group_digest,
    find_section_tables,
    is_canonical_illust_path,
    normalize_rel_path,
    parse_baselines_table,
    parse_character_profiles,
    parse_markdown_tables,
    read_utf8,
    scan_chapter_story_order,
    sha256_file,
)

FONT_CANDIDATES = (
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)
PAPER = (244, 239, 228)
INK = (40, 44, 52)
MUTED = (95, 102, 115)
ACCENT = (178, 34, 34)
DARK_PAD = (28, 30, 34)
PANEL_HEIGHT = 720
THUMB_WIDTH = 560
THUMB_HEIGHT = 374
LABEL_HEIGHT = 44
PLACE_CAP_HEIGHT = 68
HEADER_HEIGHT = 56
GAP = 14
MANIFEST_FILE = "巡检清单_v2.json"
SAFE_SHEET_NAME_RE = re.compile(r"^场景_[^/\\:*?\"<>|]+\.png$")
IGNORED_PEOPLE = frozenset({"—", "-", "无", "路人"})
OCCLUDED_FACE_RE = re.compile(r"背影|侧后|遮脸|不露脸|被下|被角|局部|虚化|远景|背向|的手")


def load_font(size):
    """Load an available CJK TrueType/OpenType font or raise RuntimeError."""
    env_font = os.environ.get("ILLUST_FONT", "").strip()
    candidates = ([env_font] if env_font else []) + list(FONT_CANDIDATES)
    for path in candidates:
        if path and os.path.isfile(path):
            return ImageFont.truetype(path, size)
    raise RuntimeError("未找到系统中文字体，请安装中文字体或设置环境变量 ILLUST_FONT")


def trunc_text(draw, text, fnt, max_width):
    """Truncate text with an ellipsis so its rendered pixel width fits max_width."""
    if draw.textlength(text, font=fnt) <= max_width:
        return text
    trimmed = text
    while len(trimmed) > 1 and draw.textlength(trimmed + "…", font=fnt) > max_width:
        trimmed = trimmed[:-1]
    return trimmed + "…"


def _parse_ep_and_anchor(ep_str, anchor_str):
    """Extract integer (ep_num, anchor_line) fallback from index cells."""
    ep_match = EPISODE_NUM_RE.search(ep_str or "")
    ep_num = int(ep_match.group(1)) if ep_match else 9999
    line_match = ANCHOR_LINE_RE.search(anchor_str or "")
    return ep_num, (int(line_match.group(1)) if line_match else 999999)


def _parse_people_specs(raw_people, alias_to_canon, loc_label, errors):
    """Parse '人物' cell into [{'canon': str, 'occluded': bool}], reporting unregistered names."""
    specs, seen = [], set()
    for part in re.split(r"[、，,/]+(?![^（(]*[）)])", raw_people or ""):
        raw_tok = part.strip()
        if not raw_tok or raw_tok in IGNORED_PEOPLE or raw_tok.startswith("—"):
            continue
        base = PAREN_SPLIT_RE.split(raw_tok)[0].strip()
        occluded = bool(OCCLUDED_FACE_RE.search(raw_tok))
        if base.endswith("的手"):
            base, occluded = base[:-2].strip(), True
        if not base or base in IGNORED_PEOPLE:
            continue
        canon = alias_to_canon.get(base)
        if not canon:
            errors.append(f"{loc_label} 人物「{base}」未在「一、固定设定 · 人物」登记名称或别名")
            continue
        if canon not in seen:
            seen.add(canon)
            specs.append({"canon": canon, "occluded": occluded})
    return specs


def _parse_short_list(raw_text):
    """Split a '现行基准简称' cell into clean short-name tokens."""
    if not raw_text or raw_text.strip() in ("—", "-", "无"):
        return []
    return [tok.strip() for tok in TOKEN_SPLIT_RE.split(raw_text) if tok.strip() and tok.strip() != "—"]


def load_validated_setting_data(illust_root):
    """Parse and strictly validate 视觉设定表.md + chapter story order."""
    md_path = os.path.join(illust_root, INDEX_FILE)
    if not os.path.isfile(md_path):
        raise SystemExit(f"找不到 {md_path}")
    parsed_tables, errors = parse_markdown_tables(read_utf8(md_path), INDEX_FILE)
    all_bases, base_errs = parse_baselines_table(illust_root, parsed_tables)
    order_map, ch_errs = scan_chapter_story_order(illust_root)
    errors.extend(base_errs + ch_errs)
    active_bases = {k: v for k, v in all_bases.items() if v["status"] == "现行"}
    alias_to_canon, profiles = parse_character_profiles(parsed_tables, active_bases)
    idx_tables = find_section_tables(parsed_tables, "插图索引")
    sig_tables = find_section_tables(parsed_tables, "常驻场景连贯签收")
    if not idx_tables:
        errors.append(f"{INDEX_FILE} 缺少「六、插图索引」表格")
    if not sig_tables:
        errors.append(f"{INDEX_FILE} 缺少「七、常驻场景连贯签收」表格")
    if errors:
        raise SystemExit("设定表校验失败：\n  - " + "\n  - ".join(errors))
    entries = _build_index_entries(illust_root, idx_tables[0], active_bases, order_map, alias_to_canon)
    signoffs = _build_signoff_specs(sig_tables[0], active_bases)
    return {
        "active_bases": active_bases,
        "alias_to_canon": alias_to_canon,
        "profiles": profiles,
        "order_map": order_map,
        "entries": entries,
        "signoffs": signoffs,
    }


def _build_index_entries(illust_root, idx_table, active_bases, order_map, alias_to_canon):
    """Validate 六、插图索引 rows and return story-ordered entry dicts."""
    required = {"集", "锚句（行号）", "成图", "地点", "人物", "现行基准简称", "状态"}
    if not required.issubset(set(idx_table["header"])):
        missing = sorted(required - set(idx_table["header"]))
        raise SystemExit(f"{INDEX_FILE}:{idx_table['line']} 插图索引缺少列：{', '.join(missing)}")
    entries, errors, seen_paths = [], [], set()
    for order_idx, row_info in enumerate(idx_table["rows"]):
        lineno, cells = row_info["line"], row_info["cells"]
        rel_img = normalize_rel_path(cells.get("成图", ""))
        if not is_canonical_illust_path(rel_img) or rel_img in seen_paths:
            errors.append(f"{INDEX_FILE}:{lineno} 成图路径非法或重复：{rel_img}")
            continue
        seen_paths.add(rel_img)
        abs_img = os.path.join(illust_root, rel_img)
        if not os.path.isfile(abs_img):
            errors.append(f"{INDEX_FILE}:{lineno} 索引中的成图不存在：{rel_img}")
        shorts = _parse_short_list(cells.get("现行基准简称", ""))
        for sh in shorts:
            if sh not in active_bases:
                errors.append(f"{INDEX_FILE}:{lineno} 引用了非现行或未登记的基准简称：{sh}")
        people_specs = _parse_people_specs(cells.get("人物", ""), alias_to_canon, f"{INDEX_FILE}:{lineno}", errors)
        ep_fb, line_fb = _parse_ep_and_anchor(cells.get("集", ""), cells.get("锚句（行号）", ""))
        ch_pos = order_map.get(rel_img)
        sort_key = (ch_pos["ep"], ch_pos["line"], ch_pos["seq"], order_idx) if ch_pos else (ep_fb, line_fb, 999, order_idx)
        place_full = cells.get("地点", "").strip()
        entries.append({
            "line": lineno,
            "rel_path": rel_img,
            "abs_path": abs_img,
            "name": os.path.basename(rel_img),
            "ep_num": sort_key[0],
            "pos_line": sort_key[1],
            "sort_key": sort_key,
            "code": ch_pos["code"] if ch_pos else f"{ep_fb:02d}-?",
            "group": PLACE_SPLIT_RE.split(place_full)[0].strip(),
            "sub_place": place_full.split("·", 1)[1].strip() if "·" in place_full else "",
            "place": place_full,
            "people_specs": people_specs,
            "people": [p["canon"] for p in people_specs],
            "active_shorts": shorts,
            "anchor": cells.get("锚句（行号）", ""),
        })
    if errors:
        raise SystemExit("插图索引校验失败：\n  - " + "\n  - ".join(errors))
    entries.sort(key=lambda item: item["sort_key"])
    return entries


def _build_signoff_specs(sig_table, active_bases):
    """Validate 七、常驻场景连贯签收 master definitions and 3-level rules."""
    required = {"空间机位组", "级别", "指定空间母版", "张数", "组SHA256", "审图·连贯签收"}
    if not required.issubset(set(sig_table["header"])):
        missing = sorted(required - set(sig_table["header"]))
        raise SystemExit(f"{INDEX_FILE}:{sig_table['line']} 常驻场景连贯签收表缺少列：{', '.join(missing)}")
    specs, errors = {}, []
    for row_info in sig_table["rows"]:
        lineno, cells = row_info["line"], row_info["cells"]
        group = cells.get("空间机位组", "").strip()
        level = cells.get("级别", "").strip()
        masters_raw = cells.get("指定空间母版", "").strip()
        if not group or group in specs:
            errors.append(f"{INDEX_FILE}:{lineno} 空间机位组为空或重复：{group}")
            continue
        if level not in GROUP_LEVELS:
            errors.append(f"{INDEX_FILE}:{lineno} 「{group}」级别须为 固定机位/同室多机位/院落全景：{level}")
        is_pure_closeup = masters_raw == "无（纯局部特写）"
        master_shorts = [] if is_pure_closeup else _parse_short_list(masters_raw)
        if not is_pure_closeup and not master_shorts:
            errors.append(f"{INDEX_FILE}:{lineno} 「{group}」必须指定空间母版（或标 无（纯局部特写））")
        for sh in master_shorts:
            if sh not in active_bases or active_bases[sh]["category"] not in SPATIAL_CATEGORIES:
                errors.append(f"{INDEX_FILE}:{lineno} 「{group}」母版「{sh}」非现行空间类基准图")
        if level == "固定机位" and not is_pure_closeup:
            if not any(active_bases.get(s, {}).get("category") in FIXED_VIEW_CATEGORIES for s in master_shorts):
                errors.append(f"{INDEX_FILE}:{lineno} 固定机位组「{group}」须绑定平视母版或场景实景，不能仅用俯视户型图顶替")
        specs[group] = {"line": lineno, "level": level, "masters": master_shorts}
    if errors:
        raise SystemExit("常驻场景连贯签收表校验失败：\n  - " + "\n  - ".join(errors))
    return specs


def _resolve_target_context(args, data):
    """Resolve target canonical identity, story position, group, people_specs, and shorts."""
    by_rel = {it["rel_path"]: it for it in data["entries"]}
    target_rel = normalize_rel_path(args.target) if args.target else ""
    if not target_rel:
        try_rel = os.path.relpath(os.path.abspath(args.image), os.path.abspath(args.root)).replace("\\", "/")
        if try_rel in by_rel:
            target_rel = try_rel
    if not target_rel or not is_canonical_illust_path(target_rel):
        raise SystemExit("新候选图尚未入索引时，必须显式传 --target 成图/第XX集_简名.png（禁猜文件名）")
    p_errs = []
    indexed = by_rel.get(target_rel)
    if indexed:
        pos_key = (args.ep or indexed["ep_num"], args.anchor_line or indexed["pos_line"])
        group = args.place or indexed["group"]
        p_specs = _parse_people_specs(args.person, data["alias_to_canon"], "--person", p_errs) if args.person else indexed["people_specs"]
        shorts = _parse_short_list(args.bases_used) if args.bases_used else indexed["active_shorts"]
    else:
        if not (args.ep and args.anchor_line and args.place):
            raise SystemExit("未入索引的新图调用 compare 时，必须同时传 --ep、--anchor-line 与 --place")
        pos_key, group = (args.ep, args.anchor_line), args.place.strip()
        p_specs = _parse_people_specs(args.person, data["alias_to_canon"], "--person", p_errs)
        shorts = _parse_short_list(args.bases_used)
    if p_errs:
        raise SystemExit("人物参数校验失败：\n  - " + "\n  - ".join(p_errs))
    for sh in shorts:
        if sh not in data["active_bases"]:
            raise SystemExit(f"引用了非现行或未知基准简称：{sh}")
    return target_rel, pos_key, group, p_specs, shorts


def _add_unique_ref(refs, seen, abs_p, label):
    """Append (norm_path, label) to refs if abs_p exists on disk and is not in seen."""
    norm = os.path.abspath(abs_p)
    if os.path.isfile(norm) and norm not in seen:
        seen.add(norm)
        refs.append((norm, label))


def auto_resolve_refs(args):
    """Collect [(abs_path, label)] of baselines, preceding shots, and linkage shots."""
    data = load_validated_setting_data(args.root)
    target_rel, pos_key, group, p_specs, shorts = _resolve_target_context(args, data)
    active, profiles = data["active_bases"], data["profiles"]
    refs, seen = [], {os.path.abspath(args.image)}
    spec = data["signoffs"].get(group)
    for sh in (spec["masters"] if spec else []):
        _add_unique_ref(refs, seen, active[sh]["abs_path"], f"空间母版 {sh}")
    for sh in shorts:
        cat = active[sh]["category"]
        prefix = "空间基准" if cat in SPATIAL_CATEGORIES else ("定妆基准" if cat in PERSON_CATEGORIES else cat)
        if cat != "目录参考":
            _add_unique_ref(refs, seen, active[sh]["abs_path"], f"{prefix} {sh}")
    for p_item in p_specs:
        canon = p_item["canon"]
        prof = profiles.get(canon, {"faces": [], "outfits": []})
        if not p_item["occluded"] and prof["faces"]:
            if not any(s in prof["faces"] for s in shorts):
                _add_unique_ref(refs, seen, active[prof["faces"][0]]["abs_path"], f"认脸母版 {prof['faces'][0]}")
    _append_story_neighbors(
        data["entries"],
        {"target_rel": target_rel, "pos_key": pos_key, "group": group, "people": [p["canon"] for p in p_specs]},
        (refs, seen),
    )
    return refs


def _append_story_neighbors(entries, query, ref_sink):
    """Append preceding first/latest group shots, person shots, and rework linkage shots."""
    refs, seen = ref_sink
    target_rel, pos_key = query["target_rel"], query["pos_key"]
    group, people = query["group"], query["people"]
    others = [it for it in entries if it["rel_path"] != target_rel]
    same_group = [it for it in others if it["group"] == group]
    before_group = [it for it in same_group if (it["ep_num"], it["pos_line"]) < pos_key]
    after_group = [it for it in same_group if (it["ep_num"], it["pos_line"]) > pos_key]
    if before_group:
        _add_unique_ref(refs, seen, before_group[0]["abs_path"], f"同机位首图 {before_group[0]['code']}·{before_group[0]['name']}")
        _add_unique_ref(refs, seen, before_group[-1]["abs_path"], f"前序同机位近图 {before_group[-1]['code']}·{before_group[-1]['name']}")
    for person in people:
        before_p = [it for it in others if person in it["people"] and (it["ep_num"], it["pos_line"]) < pos_key]
        if before_p:
            _add_unique_ref(refs, seen, before_p[-1]["abs_path"], f"前序同人({person}) {before_p[-1]['code']}·{before_p[-1]['name']}")
    if after_group:
        _add_unique_ref(refs, seen, after_group[0]["abs_path"], f"后续联动核对 {after_group[0]['code']}·{after_group[0]['name']}")


def labelled_panel(path, label, height, accent=False):
    """Scale an image to a fixed height and draw a single-line header above it."""
    with Image.open(path) as raw_img:
        image = raw_img.convert("RGB")
    width = max(1, round(image.width * height / image.height))
    image = image.resize((width, height), Image.LANCZOS)
    panel = Image.new("RGB", (width, height + LABEL_HEIGHT), PAPER)
    draw, fnt = ImageDraw.Draw(panel), load_font(22)
    draw.text((6, 6), trunc_text(draw, label, fnt, width - 12), font=fnt, fill=ACCENT if accent else INK)
    panel.paste(image, (0, LABEL_HEIGHT))
    return panel


def compare(image, bases, prevs, out, auto_refs=None):
    """Write a horizontal comparison sheet with target, baselines, and story neighbors."""
    panels = [labelled_panel(image, "本图 " + os.path.basename(image), PANEL_HEIGHT, accent=True)]
    seen = {os.path.abspath(image)}
    for path, label in (auto_refs or []):
        norm = os.path.abspath(path)
        if norm not in seen:
            seen.add(norm)
            panels.append(labelled_panel(norm, label, PANEL_HEIGHT))
    for path in bases:
        norm = os.path.abspath(path)
        if norm not in seen:
            seen.add(norm)
            panels.append(labelled_panel(norm, "基准图 " + os.path.basename(path), PANEL_HEIGHT))
    for path in prevs:
        norm = os.path.abspath(path)
        if norm not in seen:
            seen.add(norm)
            panels.append(labelled_panel(norm, "对照图 " + os.path.basename(path), PANEL_HEIGHT))
    total_w = sum(p.width for p in panels) + GAP * (len(panels) + 1)
    sheet = Image.new("RGB", (total_w, PANEL_HEIGHT + LABEL_HEIGHT + GAP * 2), PAPER)
    x_pos = GAP
    for panel in panels:
        sheet.paste(panel, (x_pos, GAP))
        x_pos += panel.width + GAP
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sheet.save(out)


def overview(folder, out, match, cols):
    """Write a thumbnail grid of PNG files in folder matching substring match."""
    files = sorted(f for f in glob.glob(os.path.join(folder, "*.png")) if match in os.path.basename(f))
    if not files:
        raise SystemExit("没有找到匹配的图片：" + folder)
    cell_h = round(THUMB_WIDTH * 2 / 3) + LABEL_HEIGHT
    rows = (len(files) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (THUMB_WIDTH + GAP) + GAP, rows * (cell_h + GAP) + GAP), PAPER)
    draw, fnt = ImageDraw.Draw(sheet), load_font(20)
    for idx, path in enumerate(files):
        with Image.open(path) as raw_img:
            image = raw_img.convert("RGB")
        image.thumbnail((THUMB_WIDTH, cell_h - LABEL_HEIGHT))
        x_pos, y_pos = GAP + (idx % cols) * (THUMB_WIDTH + GAP), GAP + (idx // cols) * (cell_h + GAP)
        draw.text((x_pos, y_pos + 8), trunc_text(draw, os.path.splitext(os.path.basename(path))[0], fnt, THUMB_WIDTH), font=fnt, fill=INK)
        sheet.paste(image, (x_pos, y_pos + LABEL_HEIGHT))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sheet.save(out)


def _render_place_sheet(spec, items, full_sha, out_path, cols):
    """Render one recurring spatial-group sheet into out_path and verify output."""
    cards = [{"file": a_p, "title": f"【空间母版】{sh}", "sub": r_p, "is_base": True} for sh, r_p, a_p, _ in spec["resolved_masters"]]
    for it in items:
        short = os.path.splitext(it["name"])[0]
        cards.append({"file": it["abs_path"], "title": f"{it['code']} · {short}", "sub": f"{it['place']}｜{it['anchor']}", "is_base": False})
    card_h = THUMB_HEIGHT + PLACE_CAP_HEIGHT
    actual_cols = min(cols, max(1, len(cards)))
    rows = (len(cards) + actual_cols - 1) // actual_cols
    sheet = Image.new("RGB", (actual_cols * (THUMB_WIDTH + GAP) + GAP, HEADER_HEIGHT + rows * (card_h + GAP) + GAP), PAPER)
    draw = ImageDraw.Draw(sheet)
    font_h, font_t, font_s = load_font(22), load_font(19), load_font(15)
    head = f"{spec['level']}巡检：{spec['group']}（母版 {len(spec['resolved_masters'])} + 成图 {len(items)} 张｜v2_fp={full_sha[:8]}）"
    draw.text((GAP, 14), head, font=font_h, fill=ACCENT)
    for idx, card in enumerate(cards):
        x_pos = GAP + (idx % actual_cols) * (THUMB_WIDTH + GAP)
        y_pos = HEADER_HEIGHT + (idx // actual_cols) * (card_h + GAP)
        with Image.open(card["file"]) as raw_img:
            fitted = ImageOps.pad(raw_img.convert("RGB"), (THUMB_WIDTH, THUMB_HEIGHT), method=Image.LANCZOS, color=DARK_PAD)
        sheet.paste(fitted, (x_pos, y_pos))
        if card["is_base"]:
            draw.rectangle([x_pos - 2, y_pos - 2, x_pos + THUMB_WIDTH + 1, y_pos + THUMB_HEIGHT + 1], outline=ACCENT, width=3)
        draw.text((x_pos + 4, y_pos + THUMB_HEIGHT + 6), trunc_text(draw, card["title"], font_t, THUMB_WIDTH - 8), font=font_t, fill=ACCENT if card["is_base"] else INK)
        draw.text((x_pos + 4, y_pos + THUMB_HEIGHT + 36), trunc_text(draw, card["sub"], font_s, THUMB_WIDTH - 8), font=font_s, fill=MUTED)
    sheet.save(out_path)
    with Image.open(out_path) as verify_im:
        verify_im.verify()


def _preflight_reconcile_stock(illust_root, data):
    """Ensure index, disk 成图/*.png, and chapter links all match (or are all empty)."""
    disk_rels = sorted(
        os.path.relpath(p, illust_root).replace("\\", "/")
        for p in glob.glob(os.path.join(illust_root, "成图", "*.png"))
    )
    entries = data["entries"]
    idx_set, disk_set, ch_set = {it["rel_path"] for it in entries}, set(disk_rels), set(data["order_map"])
    if not idx_set and not disk_set and not ch_set:
        return None
    if not entries or idx_set != disk_set:
        raise SystemExit(
            f"巡检重建中止：插图索引（{len(entries)} 行）与盘上成图（{len(disk_rels)} 张）不一致，保留原有巡检卡"
        )
    if idx_set != ch_set:
        raise SystemExit(
            f"巡检重建中止：插图索引（{len(idx_set)} 行）与正文挂接图片（{len(ch_set)} 处）不一致，保留原有巡检卡"
        )
    groups = {}
    for it in entries:
        groups.setdefault(it["group"], []).append(it)
    recurring = {g: items for g, items in sorted(groups.items()) if len(items) >= 2}
    missing_specs = [g for g in recurring if g not in data["signoffs"]]
    if missing_specs:
        raise SystemExit("以下常驻组尚未在第七节登记级别与指定空间母版：" + "、".join(missing_specs))
    for g_name, items in recurring.items():
        lvl = data["signoffs"][g_name]["level"]
        if lvl in ("同室多机位", "院落全景"):
            subs = {}
            for it in items:
                if it["sub_place"]:
                    subs[it["sub_place"]] = subs.get(it["sub_place"], 0) + 1
            dups = [f"{k}({v}次)" for k, v in subs.items() if v >= 2]
            if dups:
                raise SystemExit(f"{lvl}组「{g_name}」存在重复固定子机位 {', '.join(dups)}，须独立拆为固定机位组")
    return recurring


def _stage_one_group(group_name, items, data, stage_dir, cols):
    """Render one group sheet into stage_dir and return (fname, manifest_entry)."""
    spec = dict(data["signoffs"][group_name], group=group_name)
    resolved_masters, master_tuples = [], []
    for sh in spec["masters"]:
        b_info = data["active_bases"][sh]
        m_sha = sha256_file(b_info["abs_path"])
        resolved_masters.append((sh, b_info["rel_path"], b_info["abs_path"], m_sha))
        master_tuples.append((sh, b_info["rel_path"], m_sha))
    spec["resolved_masters"] = resolved_masters
    member_tuples = [(it["rel_path"], sha256_file(it["abs_path"])) for it in items]
    full_sha = compute_group_digest(group_name, spec["level"], master_tuples, member_tuples)
    fname = "场景_" + re.sub(r'[\\/:*?"<>|\s]+', "_", group_name) + ".png"
    staged_png = os.path.join(stage_dir, fname)
    _render_place_sheet(spec, items, full_sha, staged_png, cols)
    sheet_sha = sha256_file(staged_png)
    print(f"[{spec['level']} | {len(items)}张 | fp8={full_sha[:8]} | sha256={full_sha}] {group_name}")
    entry = {
        "level": spec["level"],
        "count": len(items),
        "group_sha256": full_sha,
        "sheet_file": fname,
        "sheet_sha256": sheet_sha,
        "masters": [{"short": s, "path": p, "sha256": h} for s, p, h in master_tuples],
        "members": [{"path": p, "sha256": h} for p, h in member_tuples],
    }
    return fname, entry


def _is_safe_managed_sheet(target_dir, fname):
    """Verify fname is a plain generated sheet basename strictly confined to target_dir."""
    if not isinstance(fname, str) or not SAFE_SHEET_NAME_RE.fullmatch(fname) or os.path.basename(fname) != fname:
        return False
    cand = os.path.abspath(os.path.join(target_dir, fname))
    return os.path.dirname(cand) == os.path.abspath(target_dir) and not os.path.islink(cand)


def _transactional_publish_dir(target_dir, next_dir, swap_fn=os.replace):
    """Atomically swap next_dir into target_dir with rollback to previous dir on failure."""
    parent = os.path.dirname(os.path.abspath(target_dir))
    base = os.path.basename(os.path.abspath(target_dir))
    backup_dir = os.path.join(parent, f".{base}_prev_{os.getpid()}")
    if os.path.exists(backup_dir):
        shutil.rmtree(backup_dir)
    had_prev = os.path.isdir(target_dir)
    if had_prev:
        swap_fn(target_dir, backup_dir)
    try:
        swap_fn(next_dir, target_dir)
    except BaseException:
        if had_prev and os.path.isdir(backup_dir) and not os.path.exists(target_dir):
            os.replace(backup_dir, target_dir)
        raise
    if os.path.isdir(backup_dir):
        shutil.rmtree(backup_dir, ignore_errors=True)


def by_place(illust_root, out_dir=None, cols=4):
    """Build complete next-gen sheet directory and publish via all-or-nothing directory swap."""
    canonical_rel = os.path.join("归档", "候选", "场景巡检")
    canonical_dir = os.path.abspath(os.path.join(illust_root, canonical_rel))
    if out_dir:
        req_dir = os.path.abspath(out_dir if os.path.isabs(out_dir) else os.path.join(illust_root, out_dir))
        if os.path.normcase(req_dir) != os.path.normcase(canonical_dir):
            print(f"提示：巡检目录已统一锁定为 {canonical_rel}（忽略非标准 --out-dir）")
    data = load_validated_setting_data(illust_root)
    recurring = _preflight_reconcile_stock(illust_root, data)
    if recurring is None:
        print("尚无现行成图，保持现有巡检输出不变")
        return
    target_dir = canonical_dir
    parent_dir = os.path.dirname(target_dir)
    os.makedirs(parent_dir, exist_ok=True)
    prev_manifest_path = os.path.join(target_dir, MANIFEST_FILE)
    prev_managed = set()
    if os.path.isfile(prev_manifest_path):
        try:
            prev_data = json.loads(read_utf8(prev_manifest_path))
            for g_val in (prev_data.get("groups") or {}).values():
                s_file = g_val.get("sheet_file", "")
                if _is_safe_managed_sheet(target_dir, s_file):
                    prev_managed.add(s_file)
        except json.JSONDecodeError:
            prev_managed = set()
    next_dir = os.path.join(parent_dir, f".{os.path.basename(target_dir)}_next_{os.getpid()}")
    if os.path.exists(next_dir):
        shutil.rmtree(next_dir)
    os.makedirs(next_dir, exist_ok=True)
    try:
        active_files, manifest_groups = set(), {}
        for group_name, items in recurring.items():
            fname, entry = _stage_one_group(group_name, items, data, next_dir, cols)
            active_files.add(fname)
            manifest_groups[group_name] = entry
        if os.path.isdir(target_dir):
            for existing in os.listdir(target_dir):
                src_e = os.path.join(target_dir, existing)
                if existing not in prev_managed and existing != MANIFEST_FILE and existing not in active_files and os.path.isfile(src_e):
                    shutil.copy2(src_e, os.path.join(next_dir, existing))
        with open(os.path.join(next_dir, MANIFEST_FILE), "w", encoding="utf-8") as handle:
            json.dump({"schema": "story-illust-manifest-v2", "groups": manifest_groups}, handle, ensure_ascii=False, indent=2)
        _transactional_publish_dir(target_dir, next_dir)
    finally:
        if os.path.isdir(next_dir):
            shutil.rmtree(next_dir, ignore_errors=True)
    print(f"常驻空间巡检图与清单已一致发布：{len(active_files)} 组（{target_dir}）")


def _build_parser():
    """Construct CLI argument parser for contact.py."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    cmp_p = sub.add_parser("compare")
    cmp_p.add_argument("--image", required=True)
    cmp_p.add_argument("--root", default="")
    cmp_p.add_argument("--target", default="")
    cmp_p.add_argument("--ep", type=int, default=0)
    cmp_p.add_argument("--anchor-line", type=int, default=0)
    cmp_p.add_argument("--place", default="")
    cmp_p.add_argument("--person", default="")
    cmp_p.add_argument("--bases-used", default="")
    cmp_p.add_argument("--base", nargs="*", default=[])
    cmp_p.add_argument("--prev", nargs="*", default=[])
    cmp_p.add_argument("--out", required=True)
    ov_p = sub.add_parser("overview")
    ov_p.add_argument("--dir", required=True)
    ov_p.add_argument("--out", required=True)
    ov_p.add_argument("--match", default="")
    ov_p.add_argument("--cols", type=int, default=5)
    bp_p = sub.add_parser("by-place")
    bp_p.add_argument("--root", required=True)
    bp_p.add_argument("--out-dir", default=os.path.join("归档", "候选", "场景巡检"))
    bp_p.add_argument("--cols", type=int, default=4)
    return parser


def main():
    """CLI entry point."""
    args = _build_parser().parse_args()
    if args.command == "compare":
        auto_refs = auto_resolve_refs(args) if args.root else None
        compare(args.image, args.base, args.prev, args.out, auto_refs=auto_refs)
    elif args.command == "overview":
        overview(args.dir, args.out, args.match, args.cols)
    else:
        by_place(args.root, args.out_dir, args.cols)


if __name__ == "__main__":
    main()
