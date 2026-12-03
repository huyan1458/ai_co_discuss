"""Compose annotated setting sheets: main image, leader-line callouts, insets, and side notes."""
import os

from PIL import Image, ImageDraw, ImageFont

FONT_REGULAR_CANDIDATES = (
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)
FONT_BOLD_CANDIDATES = (
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)
INK = (40, 44, 52)
ACCENT = (178, 34, 34)
PAPER = (244, 239, 228)
GREY = (110, 110, 110)
BORDER = (180, 170, 150)
TAGS = {
    "原": ("原文", (52, 101, 164)),
    "补": ("插图补", (196, 120, 20)),
    "缺": ("未画到", (120, 120, 120)),
}
NO_LINE_START = frozenset("，。；：、）」』”’！？》%")
INSET_HEIGHT = 300
MIN_SHEET_HEIGHT = 900
BOTTOM_PAD = 40
GAP = 16
ALLOWED_COMPOSE_KWARGS = frozenset({"labels", "routes", "callouts", "insets", "notes", "panel_w"})


def font(size, bold=False):
    """Load regular or bold CJK font at size, or raise RuntimeError if unavailable."""
    env_key = "ILLUST_FONT_BOLD" if bold else "ILLUST_FONT"
    env_val = os.environ.get(env_key, "").strip() or os.environ.get("ILLUST_FONT", "").strip()
    pool = ([env_val] if env_val else []) + list(FONT_BOLD_CANDIDATES if bold else FONT_REGULAR_CANDIDATES)
    for path in pool:
        if path and os.path.isfile(path):
            return ImageFont.truetype(path, size)
    raise RuntimeError(
        "未找到可用的系统中文字体，请安装中文字体或设置环境变量 ILLUST_FONT / ILLUST_FONT_BOLD"
    )


def halo_text(draw, xy, text, size, style=None):
    """Draw text with a paper-colored stroke halo so it remains legible over imagery."""
    cfg = style or {}
    draw.text(
        xy,
        text,
        font=font(size, cfg.get("bold", False)),
        fill=cfg.get("fill", INK),
        anchor=cfg.get("anchor", "mm"),
        stroke_width=max(2, size // 7),
        stroke_fill=PAPER,
    )


def wrap(text, fnt, width, draw):
    """Wrap CJK text to pixel width, avoiding forbidden line-initial punctuation."""
    lines, current = [], ""
    for ch in text:
        if draw.textlength(current + ch, font=fnt) <= width or not current:
            current += ch
            continue
        if ch in NO_LINE_START:
            cut = len(current) - 1
            while cut > 1 and current[cut] in NO_LINE_START:
                cut -= 1
            lines.append(current[:cut])
            current = current[cut:] + ch
        else:
            lines.append(current)
            current = ch
    lines.append(current)
    return lines


def draw_routes(draw, routes):
    """Draw solid or dashed polyline routes onto draw."""
    for pts, color, dashed, width in routes:
        for idx in range(len(pts) - 1):
            (x1, y1), (x2, y2) = pts[idx], pts[idx + 1]
            if not dashed:
                draw.line([(x1, y1), (x2, y2)], fill=color, width=width)
                continue
            steps = max(1, int(((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5 // 14))
            for k in range(0, steps, 2):
                a, b = k / steps, min(1.0, (k + 1) / steps)
                p1 = (x1 + (x2 - x1) * a, y1 + (y2 - y1) * a)
                p2 = (x1 + (x2 - x1) * b, y1 + (y2 - y1) * b)
                draw.line([p1, p2], fill=color, width=width)


def draw_callouts(draw, callouts):
    """Draw numbered leader-line callout badges."""
    for ax, ay, lx, ly, num in callouts:
        draw.line([(ax, ay), (lx, ly)], fill=PAPER, width=5)
        draw.line([(ax, ay), (lx, ly)], fill=ACCENT, width=2)
        draw.ellipse([ax - 5, ay - 5, ax + 5, ay + 5], fill=ACCENT, outline=PAPER, width=2)
        draw.ellipse([lx - 17, ly - 17, lx + 17, ly + 17], fill=ACCENT, outline=PAPER, width=3)
        draw.text((lx, ly), str(num), font=font(20, True), fill=PAPER, anchor="mm")


def draw_insets(sheet, draw, img, insets, layout):
    """Crop detail insets from img and place them in a strip below the main image."""
    if not insets:
        return
    top, width = layout
    slot = (width - GAP * (len(insets) + 1)) // len(insets)
    x_pos = GAP
    for box, caption in insets:
        crop = img.crop(box)
        scale = min(slot / crop.width, (INSET_HEIGHT - 72) / crop.height)
        resized = crop.resize((max(1, int(crop.width * scale)), max(1, int(crop.height * scale))), Image.LANCZOS)
        cx = x_pos + (slot - resized.width) // 2
        sheet.paste(resized, (cx, top + GAP))
        draw.rectangle([cx - 1, top + GAP - 1, cx + resized.width, top + GAP + resized.height], outline=BORDER, width=2)
        draw.text((x_pos + slot // 2, top + GAP + resized.height + 22), caption, font=font(18, True), fill=INK, anchor="mm")
        x_pos += slot + GAP


def _layout_or_draw_notes(draw, box, header_pair, notes, dry_run=False):
    """Measure or render the right-hand notes column using identical font metrics."""
    x_pos, y_pos, width = box
    title, subtitle = header_pair
    if not dry_run:
        draw.text((x_pos, y_pos), title, font=font(34, True), fill=INK)
    y_pos += 54
    for ln in wrap(subtitle, font(19), width, draw):
        if not dry_run:
            draw.text((x_pos, y_pos), ln, font=font(19), fill=GREY)
        y_pos += 28
    y_pos += 8
    tx = x_pos
    for label, color in TAGS.values():
        tag_w = draw.textlength(label, font=font(15, True)) + 14
        if not dry_run:
            draw.rounded_rectangle([tx, y_pos, tx + tag_w, y_pos + 24], radius=5, fill=color)
            draw.text((tx + tag_w / 2, y_pos + 12), label, font=font(15, True), fill=PAPER, anchor="mm")
        tx += tag_w + 8
    y_pos += 38
    if not dry_run:
        draw.line([(x_pos, y_pos), (x_pos + width, y_pos)], fill=BORDER, width=2)
    y_pos += 16
    for head, body, tag in notes:
        if not dry_run:
            draw.text((x_pos, y_pos), head, font=font(21, True), fill=ACCENT)
        if tag and not dry_run:
            label, color = TAGS[tag]
            hx = x_pos + draw.textlength(head, font=font(21, True)) + 10
            bw = draw.textlength(label, font=font(14, True)) + 12
            draw.rounded_rectangle([hx, y_pos + 5, hx + bw, y_pos + 27], radius=5, fill=color)
            draw.text((hx + bw / 2, y_pos + 16), label, font=font(14, True), fill=PAPER, anchor="mm")
        y_pos += 32
        for ln in wrap(body, font(18), width, draw):
            if not dry_run:
                draw.text((x_pos, y_pos), ln, font=font(18), fill=INK)
            y_pos += 27
        y_pos += 10
    return y_pos


def compose(src, out, title, subtitle, **kwargs):
    """Build an annotated setting sheet from a file path or PIL.Image and save to out."""
    unknown = set(kwargs) - ALLOWED_COMPOSE_KWARGS
    if unknown:
        raise TypeError(f"compose() got unexpected keyword arguments: {sorted(unknown)}")
    labels = tuple(kwargs.get("labels", ()))
    routes = tuple(kwargs.get("routes", ()))
    callouts = tuple(kwargs.get("callouts", ()))
    insets = tuple(kwargs.get("insets", ()))
    notes = tuple(kwargs.get("notes", ()))
    panel_w = kwargs.get("panel_w", 580)
    if isinstance(src, Image.Image):
        img = src.convert("RGB")
    else:
        with Image.open(src) as raw_img:
            img = raw_img.convert("RGB")
    width, height = img.size
    total_h = height + (INSET_HEIGHT if insets else 0)
    probe_draw = ImageDraw.Draw(Image.new("RGB", (8, 8), PAPER))
    notes_box = (width + 36, 40, panel_w - 72)
    measured_end = _layout_or_draw_notes(probe_draw, notes_box, (title, subtitle), notes, dry_run=True)
    canvas_h = max(total_h, MIN_SHEET_HEIGHT, int(measured_end) + BOTTOM_PAD)
    sheet = Image.new("RGB", (width + panel_w, canvas_h), PAPER)
    sheet.paste(img, (0, 0))
    draw = ImageDraw.Draw(sheet)
    draw_routes(draw, routes)
    for lx, ly, text, size, color, marker in labels:
        if marker:
            draw.ellipse([lx - 7, ly - 7, lx + 7, ly + 7], fill=color, outline=PAPER, width=3)
            halo_text(draw, (lx + 12, ly), text, size, {"fill": color, "bold": True, "anchor": "lm"})
        else:
            halo_text(draw, (lx, ly), text, size, {"fill": color, "bold": True})
    draw_callouts(draw, callouts)
    draw_insets(sheet, draw, img, insets, (height, width))
    end_y = _layout_or_draw_notes(draw, notes_box, (title, subtitle), notes, dry_run=False)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sheet.save(out)
    return end_y
