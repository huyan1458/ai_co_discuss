"""Shared Markdown table parser, canonical path helpers, and digest functions.

Provides strict ATX-section-aware table parsing (preserving escaped pipes and
reporting column-count mismatches with line numbers), story-order scanning from
chapter Markdown image links, explicit character alias resolution, and v2
composite spatial-group manifest SHA-256 digests.
"""
import glob
import hashlib
import json
import os
import re

INDEX_FILE = "视觉设定表.md"
ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
TABLE_SEP_RE = re.compile(r"^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$")
UNESCAPED_PIPE_RE = re.compile(r"(?<!\\)\|")
CANONICAL_IMG_RE = re.compile(r"^成图/[^/\\]+\.png$")
CHAPTER_LINK_RE = re.compile(r"!\[[^\]]*\]\(([^)]*)\)")
LINK_TITLE_SUFFIX_RE = re.compile(r"""\s+(?:"[^"]*"|'[^']*')\s*$""")
EPISODE_NUM_RE = re.compile(r"(\d+)")
ANCHOR_LINE_RE = re.compile(r"(?:\d+\s*:\s*|L)(\d+)")
PLACE_SPLIT_RE = re.compile(r"[·（(]")
TOKEN_SPLIT_RE = re.compile(r"[、，,;；]")
PAREN_SPLIT_RE = re.compile(r"[（(]")

BASELINE_CATEGORIES = frozenset({
    "人物脸部",
    "人物转面",
    "人物设定",
    "场景全景",
    "户型",
    "平视母版",
    "场景实景",
    "地图底图",
    "道具",
    "影调参考",
    "目录参考",
})
SPATIAL_CATEGORIES = frozenset({"平视母版", "户型", "场景实景", "场景全景"})
FIXED_VIEW_CATEGORIES = frozenset({"平视母版", "场景实景"})
PERSON_CATEGORIES = frozenset({"人物脸部", "人物转面", "人物设定"})
BASELINE_STATUSES = frozenset({"现行", "待复核", "作废"})
GROUP_LEVELS = frozenset({"固定机位", "同室多机位", "院落全景"})


def read_utf8(path):
    """Read and return full UTF-8 text from path."""
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def sha256_file(path):
    """Compute full 64-character lowercase SHA-256 hex digest of a file."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def normalize_rel_path(raw):
    """Normalize a Markdown path cell into clean forward-slash relative form."""
    cleaned = raw.strip().strip("`").strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def is_confined_to_root(root_dir, candidate_abs):
    """Return True if candidate_abs stays strictly inside root_dir."""
    norm_root = os.path.abspath(root_dir)
    norm_cand = os.path.abspath(candidate_abs)
    try:
        return os.path.commonpath([norm_root, norm_cand]) == norm_root
    except ValueError:
        return False


def is_canonical_illust_path(rel_path):
    """Return True if rel_path is strictly '成图/<filename>.png' with no '..'."""
    if not rel_path or ".." in rel_path.split("/"):
        return False
    return bool(CANONICAL_IMG_RE.match(rel_path))


def split_md_row(line):
    """Split a pipe-bounded Markdown row on unescaped '|', or return None."""
    stripped = line.strip()
    if not (stripped.startswith("|") and stripped.endswith("|") and len(stripped) >= 2):
        return None
    inner = stripped[1:-1]
    return [cell.replace(r"\|", "|").strip() for cell in UNESCAPED_PIPE_RE.split(inner)]


def _consume_table(lines, idx, headings, source_name, errors):
    """Parse one Markdown table starting at idx and return (table_dict, next_idx)."""
    header = split_md_row(lines[idx])
    prefix = f"{source_name}:" if source_name else ""
    rows, cur = [], idx + 2
    while cur < len(lines) and lines[cur].lstrip().startswith("|"):
        cells = split_md_row(lines[cur])
        if cells is None:
            errors.append(f"{prefix}{cur + 1} 表格行缺少闭合竖线")
        elif len(cells) != len(header):
            errors.append(f"{prefix}{cur + 1} 表格列数不匹配（表头 {len(header)} 列，本行 {len(cells)} 列）")
        else:
            rows.append({"line": cur + 1, "cells": dict(zip(header, cells))})
        cur += 1
    table_info = {
        "line": idx + 1,
        "h2": headings.get(2, ""),
        "h3": headings.get(3, ""),
        "heading": headings.get(3) or headings.get(2) or headings.get(1, ""),
        "header": header,
        "rows": rows,
    }
    return table_info, cur


def parse_markdown_tables(text, source_name=""):
    """Parse all ATX-scoped Markdown tables and return (tables, errors)."""
    lines, headings = text.splitlines(), {}
    parsed, errors, idx = [], [], 0
    while idx < len(lines):
        match = ATX_HEADING_RE.match(lines[idx])
        if match:
            level = len(match.group(1))
            headings[level] = match.group(2).strip()
            for deeper in [k for k in headings if k > level]:
                del headings[deeper]
            idx += 1
            continue
        is_header = lines[idx].lstrip().startswith("|") and split_md_row(lines[idx]) is not None
        has_sep = idx + 1 < len(lines) and bool(TABLE_SEP_RE.match(lines[idx + 1]))
        if not (is_header and has_sep):
            idx += 1
            continue
        sep_cells = split_md_row(lines[idx + 1])
        head_cells = split_md_row(lines[idx])
        if sep_cells is None or len(sep_cells) != len(head_cells):
            prefix = f"{source_name}:" if source_name else ""
            errors.append(f"{prefix}{idx + 2} 表头分隔行列数与表头不一致")
            idx += 2
            continue
        table_info, idx = _consume_table(lines, idx, headings, source_name, errors)
        parsed.append(table_info)
    return parsed, errors


def find_section_tables(parsed_tables, h2_keyword):
    """Return tables belonging to the H2 section matching h2_keyword."""
    return [tbl for tbl in parsed_tables if h2_keyword in tbl.get("h2", "")]


def compute_group_digest(group_name, level, masters, members):
    """Compute 64-hex SHA-256 over canonical v2 spatial-group manifest."""
    payload = {
        "schema": "story-illust-group-v2",
        "group": group_name,
        "level": level,
        "masters": [{"short": s, "path": p, "sha256": h} for s, p, h in masters],
        "members": [{"path": p, "sha256": h} for p, h in members],
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _extract_md_link_path(raw_target):
    """Extract clean link destination without truncating valid spaces in filenames."""
    stripped = raw_target.strip()
    if not stripped:
        return ""
    if stripped.startswith("<") and ">" in stripped:
        return stripped[1:stripped.index(">")].strip()
    return LINK_TITLE_SUFFIX_RE.sub("", stripped).strip()


def scan_chapter_story_order(illust_root):
    """Scan ../正文/第*集_*.md image links and return (order_map, errors)."""
    zw_dir = os.path.abspath(os.path.join(illust_root, "..", "正文"))
    order_map, errors = {}, []
    if not os.path.isdir(zw_dir):
        return order_map, errors
    for ch_path in sorted(glob.glob(os.path.join(zw_dir, "第*集_*.md"))):
        ch_name = os.path.basename(ch_path)
        ep_match = re.search(r"第(\d+)集", ch_name)
        if not ep_match:
            continue
        ep_num, seq = int(ep_match.group(1)), 0
        for lineno, line in enumerate(read_utf8(ch_path).splitlines(), 1):
            for raw_target in CHAPTER_LINK_RE.findall(line):
                dest = _extract_md_link_path(raw_target)
                if not dest:
                    errors.append(f"正文/{ch_name}:{lineno} 图片链接为空")
                    continue
                abs_target = os.path.normpath(os.path.join(os.path.dirname(ch_path), dest))
                if not is_confined_to_root(illust_root, abs_target):
                    errors.append(f"正文/{ch_name}:{lineno} 图片链接越出插图目录：{dest}")
                    continue
                rel_target = os.path.relpath(abs_target, os.path.abspath(illust_root)).replace("\\", "/")
                if not is_canonical_illust_path(rel_target):
                    errors.append(f"正文/{ch_name}:{lineno} 图片链接未指向插图/成图/*.png：{dest}")
                    continue
                if not os.path.isfile(abs_target):
                    errors.append(f"正文/{ch_name}:{lineno} 引用的插图文件不存在：{rel_target}")
                    continue
                seq += 1
                if rel_target in order_map:
                    prev = order_map[rel_target]
                    errors.append(f"正文重复引用同一张成图 {rel_target}：{prev['chapter']}:{prev['line']} 与 {ch_name}:{lineno}")
                    continue
                order_map[rel_target] = {"ep": ep_num, "line": lineno, "seq": seq, "code": f"{ep_num:02d}-{seq}", "chapter": ch_name}
    return order_map, errors


def _validate_baseline_row(illust_root, row_info, seen, errors):
    """Validate one row in 三、基准图清单 and return normalized entry or None."""
    lineno, cells = row_info["line"], row_info["cells"]
    short = cells.get("简称", "").strip()
    category = cells.get("类别", "").strip()
    raw_file = cells.get("文件", "").strip().strip("`").strip()
    rel_path = normalize_rel_path(raw_file)
    status = cells.get("状态", "").strip()
    if not short or TOKEN_SPLIT_RE.search(short):
        errors.append(f"{INDEX_FILE}:{lineno} 基准图简称须为单一名称：{short or '空'}")
        return None
    if short in seen:
        errors.append(f"{INDEX_FILE}:{lineno} 基准图简称重复：{short}")
        return None
    if category not in BASELINE_CATEGORIES:
        errors.append(f"{INDEX_FILE}:{lineno} 基准图「{short}」类别非法：{category or '空'}")
        return None
    if status not in BASELINE_STATUSES:
        errors.append(f"{INDEX_FILE}:{lineno} 基准图「{short}」状态非法：{status or '空'}")
        return None
    if not rel_path or os.path.isabs(raw_file) or TOKEN_SPLIT_RE.search(rel_path):
        errors.append(f"{INDEX_FILE}:{lineno} 基准图「{short}」文件列须为作品插图内单一相对路径：{raw_file or '空'}")
        return None
    abs_path = os.path.normpath(os.path.join(illust_root, rel_path))
    if not is_confined_to_root(illust_root, abs_path):
        errors.append(f"{INDEX_FILE}:{lineno} 基准图「{short}」路径越出插图目录：{rel_path}")
        return None
    if status in ("现行", "待复核"):
        exists = os.path.isdir(abs_path) if category == "目录参考" else os.path.isfile(abs_path)
        if not exists:
            errors.append(f"{INDEX_FILE}:{lineno} 基准图「{short}」（{status}）文件不存在：{rel_path}")
    return {"short": short, "category": category, "rel_path": rel_path, "abs_path": abs_path, "status": status, "line": lineno}


def parse_baselines_table(illust_root, parsed_tables):
    """Parse and validate 三、基准图清单, returning (baseline_map, errors)."""
    sec_tables = find_section_tables(parsed_tables, "基准图清单")
    errors, mapping = [], {}
    if not sec_tables:
        return mapping, [f"{INDEX_FILE} 缺少「三、基准图清单」表格"]
    tbl = sec_tables[0]
    required = {"简称", "类别", "文件", "状态"}
    if not required.issubset(set(tbl["header"])):
        missing = sorted(required - set(tbl["header"]))
        return mapping, [f"{INDEX_FILE}:{tbl['line']} 基准图清单缺少必需列：{', '.join(missing)}"]
    for row_info in tbl["rows"]:
        entry = _validate_baseline_row(illust_root, row_info, mapping, errors)
        if entry:
            mapping[entry["short"]] = entry
    return mapping, errors


def parse_character_profiles(parsed_tables, active_bases):
    """Parse explicit character names, 别名, and declared baselines from 一、固定设定."""
    alias_to_canon, profiles = {}, {}
    for tbl in find_section_tables(parsed_tables, "固定设定"):
        if "人物" not in tbl["header"]:
            continue
        for row_info in tbl["rows"]:
            cells = row_info["cells"]
            canon = PAREN_SPLIT_RE.split(cells.get("人物", ""))[0].strip()
            if not canon or canon == "—":
                continue
            raw_aliases = cells.get("别名", "")
            alias_list = [a.strip() for a in TOKEN_SPLIT_RE.split(raw_aliases) if a.strip() and a.strip() != "—"]
            declared_shorts = []
            for seg in re.split(r"[；;]", cells.get("基准图", "")):
                seg_clean = re.sub(r"^认脸用\s*", "", seg.strip())
                for tok in TOKEN_SPLIT_RE.split(seg_clean):
                    sh = PAREN_SPLIT_RE.split(tok)[0].strip()
                    if sh in active_bases and sh not in declared_shorts:
                        declared_shorts.append(sh)
            faces = [s for s in declared_shorts if active_bases[s]["category"] == "人物脸部"]
            outfits = [s for s in declared_shorts if active_bases[s]["category"] in ("人物转面", "人物设定")]
            profiles[canon] = {"canonical": canon, "faces": faces, "outfits": outfits, "line": row_info["line"]}
            alias_to_canon[canon] = canon
            for al in alias_list:
                alias_to_canon[al] = canon
    return alias_to_canon, profiles
