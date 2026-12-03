"""Parameterized page-builder functions for assembling an illustration & setting PDF book."""
import os

from PIL import Image, ImageDraw

from sheet import ACCENT, BORDER, GREY, INK, PAPER, compose, font, wrap

DEFAULT_WIDTH = 2116
DEFAULT_HEIGHT = 1324
CHAR_TARGET_HEIGHT = 1024
CHAR_GAP = 16


def text_page(title, blocks, sub="", page_size=(DEFAULT_WIDTH, DEFAULT_HEIGHT)):
    """Render a two-column text page with title, optional subtitle, and headed blocks."""
    width, height = page_size
    page = Image.new("RGB", (width, height), PAPER)
    draw = ImageDraw.Draw(page)
    y_pos = 90
    draw.text((120, y_pos), title, font=font(56, True), fill=INK)
    y_pos += 90
    if sub:
        draw.text((120, y_pos), sub, font=font(24), fill=GREY)
        y_pos += 60
    draw.line([(120, y_pos), (width - 120, y_pos)], fill=BORDER, width=3)
    y_pos += 40
    col_w = (width - 360) // 2
    x_pos, top_y = 120, y_pos
    for head, body in blocks:
        lines = wrap(body, font(22), col_w, draw)
        need_h = 44 + len(lines) * 34 + 24
        if y_pos + need_h > height - 80 and x_pos == 120:
            x_pos = 120 + col_w + 120
            y_pos = top_y
        draw.text((x_pos, y_pos), head, font=font(28, True), fill=ACCENT)
        y_pos += 44
        for ln in lines:
            draw.text((x_pos, y_pos), ln, font=font(22), fill=INK)
            y_pos += 34
        y_pos += 24
    return page


def cover(illust_root, cover_rel, title, subtitle, summary=""):
    """Render a book cover page from cover_rel inside illust_root."""
    src_path = cover_rel if os.path.isabs(cover_rel) else os.path.join(illust_root, cover_rel)
    with Image.open(src_path) as raw_img:
        base = raw_img.convert("RGB")
    scaled_h = max(DEFAULT_HEIGHT, int(DEFAULT_WIDTH * base.height / base.width))
    page = base.resize((DEFAULT_WIDTH, scaled_h), Image.LANCZOS).crop((0, 0, DEFAULT_WIDTH, DEFAULT_HEIGHT))
    draw = ImageDraw.Draw(page, "RGBA")
    draw.rectangle([0, DEFAULT_HEIGHT - 380, DEFAULT_WIDTH, DEFAULT_HEIGHT], fill=(244, 239, 228, 235))
    draw.text((120, DEFAULT_HEIGHT - 330), title, font=font(96, True), fill=INK)
    draw.text((124, DEFAULT_HEIGHT - 200), subtitle, font=font(40, True), fill=ACCENT)
    if summary:
        draw.text((124, DEFAULT_HEIGHT - 135), summary, font=font(28), fill=GREY)
    return page


def char_page(illust_root, person_spec, out_rel, notes, panel_w=620):
    """Compose a character sheet in memory (no temp file in 基准图/) and save to out_rel."""
    name, face_rel, body_rel, subtitle = person_spec
    face_path = face_rel if os.path.isabs(face_rel) else os.path.join(illust_root, face_rel)
    body_path = body_rel if os.path.isabs(body_rel) else os.path.join(illust_root, body_rel)
    out_path = out_rel if os.path.isabs(out_rel) else os.path.join(illust_root, out_rel)
    with Image.open(face_path) as raw_f, Image.open(body_path) as raw_b:
        face_im = raw_f.convert("RGB")
        body_im = raw_b.convert("RGB")
    face_im = face_im.resize((int(face_im.width * CHAR_TARGET_HEIGHT / face_im.height), CHAR_TARGET_HEIGHT), Image.LANCZOS)
    body_im = body_im.resize((int(body_im.width * CHAR_TARGET_HEIGHT / body_im.height), CHAR_TARGET_HEIGHT), Image.LANCZOS)
    combined = Image.new("RGB", (face_im.width + body_im.width + CHAR_GAP, CHAR_TARGET_HEIGHT), PAPER)
    combined.paste(face_im, (0, 0))
    combined.paste(body_im, (face_im.width + CHAR_GAP, 0))
    compose(combined, out_path, name, subtitle, notes=notes, panel_w=panel_w)
    return out_path


def fit(path, page_size=(DEFAULT_WIDTH, DEFAULT_HEIGHT)):
    """Fit an existing image or setting sheet onto a centered book page."""
    width, height = page_size
    with Image.open(path) as raw_img:
        image = raw_img.convert("RGB")
    scale = min(width / image.width, height / image.height)
    resized = image.resize((max(1, int(image.width * scale)), max(1, int(image.height * scale))), Image.LANCZOS)
    page = Image.new("RGB", (width, height), PAPER)
    page.paste(resized, ((width - resized.width) // 2, ((height - resized.height) // 2)))
    return page


def illust_page(illust_root, img_rel, title, anchor, note=""):
    """Render an episode illustration page resolving img_rel directly under illust_root."""
    img_path = img_rel if os.path.isabs(img_rel) else os.path.join(illust_root, img_rel)
    with Image.open(img_path) as raw_img:
        image = raw_img.convert("RGB")
    scale = (DEFAULT_HEIGHT - 260) / image.height
    resized = image.resize((max(1, int(image.width * scale)), max(1, int(image.height * scale))), Image.LANCZOS)
    page = Image.new("RGB", (DEFAULT_WIDTH, DEFAULT_HEIGHT), PAPER)
    page.paste(resized, ((DEFAULT_WIDTH - resized.width) // 2, 60))
    draw = ImageDraw.Draw(page)
    y_pos = 60 + resized.height + 30
    draw.text((DEFAULT_WIDTH // 2, y_pos), title, font=font(30, True), fill=INK, anchor="mt")
    draw.text((DEFAULT_WIDTH // 2, y_pos + 50), anchor, font=font(22), fill=GREY, anchor="mt")
    if note:
        draw.text((DEFAULT_WIDTH // 2, y_pos + 92), note, font=font(20), fill=ACCENT, anchor="mt")
    return page
