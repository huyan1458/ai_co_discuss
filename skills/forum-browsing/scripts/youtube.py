# /// script
# requires-python = ">=3.10"
# dependencies = ["yt-dlp==2026.11.23"]
# ///
"""YouTube 客户端：经 yt-dlp 搜索视频，读视频简介、字幕和热门评论，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（站内搜索）、topic（读视频，可多个）、status（检查会话文件与一次真实读取）。
默认匿名读取；遇到 YouTube 人机验证时，由用户导出 Cookie 文件，见 references/youtube.md。
"""

import argparse
import logging
from pathlib import Path
import re
import sys

from common import emit, resolve_proxy
from video_common import (ALL_COMMENTS, DEFAULT_COMMENTS, MAX_TARGETS, VideoError, build_topic,
                          comment_post, cookie_file, extract, search_item, ydl_options)


SITE = "youtube"
PAGE_SIZE = 20
MAX_PAGE = 5
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
PREFERRED_LANGUAGES = ("zh-Hans", "zh-CN", "zh", "zh-Hant", "zh-TW", "en")
# status 用 YouTube 第一个视频做探测：时长 19 秒，长期公开
PROBE_VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw"
LOGGER = logging.getLogger("forum_browsing")


def video_url(target):
    """视频 ID 或链接统一为链接；其他网站的链接拒绝。"""
    text = target.strip()
    if VIDEO_ID.match(text):
        return f"https://www.youtube.com/watch?v={text}"
    if re.search(r"(^|[/.])(youtube\.com|youtu\.be)/", text if "://" in text else f"https://{text}"):
        return text
    raise VideoError("bad_input", f"不是 YouTube 视频链接或 ID：{target}")


def no_subtitle(info):
    """搜索时不取字幕。"""
    return "未读取", None


def first_vtt(tracks, keys):
    """按 keys 顺序找第一条有 vtt 格式的字幕轨。"""
    for key in keys:
        entry = next((item for item in tracks.get(key) or [] if item.get("ext") == "vtt"), None)
        if entry:
            return key, entry
    return None, None


def subtitle_picker(info):
    """优先作者上传的字幕（原语言 > 中文 > 英文），其次原语言自动字幕。"""
    language = info.get("language") or ""
    manual = {key: value for key, value in (info.get("subtitles") or {}).items() if key != "live_chat"}
    keys = [language, *(key for key in manual if language and key.startswith(language)),
            *PREFERRED_LANGUAGES, *manual]
    key, entry = first_vtt(manual, [key for key in keys if key])
    if entry:
        return f"作者上传字幕（{key}）", entry
    auto = info.get("automatic_captions") or {}
    keys = [f"{language}-orig", language, *(key for key in auto if key.endswith("-orig")), "en"]
    key, entry = first_vtt(auto, [key for key in keys if key])
    if entry:
        return f"自动字幕（{key}）", entry
    return "无字幕", None


def search(args, proxy):
    """用 yt-dlp 的 ytsearch 搜索；翻页会重新取前面的结果。"""
    if not 1 <= args.page <= MAX_PAGE:
        raise VideoError("bad_input", f"页码限 1–{MAX_PAGE}")
    options = dict(ydl_options(SITE, proxy), extract_flat="in_playlist")
    count = PAGE_SIZE * args.page + 1
    info, _, _ = extract(f"ytsearch{count}:{args.query}", options, no_subtitle)
    entries = list(info.get("entries") or [])
    topics = [search_item(item.get("id"), item.get("title"), f"https://www.youtube.com/watch?v={item.get('id')}",
                          item.get("channel") or item.get("uploader"), item.get("timestamp"), None,
                          item.get("description") or "", duration=item.get("duration"),
                          views=item.get("view_count"))
              for item in entries[PAGE_SIZE * (args.page - 1):PAGE_SIZE * args.page]]
    return {"query": args.query, "page": args.page, "source": "YouTube 站内搜索（yt-dlp）",
            "has_more": len(entries) > PAGE_SIZE * args.page, "topics": topics}


def read_topic(target, args, proxy):
    """读一个视频：元信息、简介、字幕和热门评论。"""
    limit = ALL_COMMENTS if args.all else DEFAULT_COMMENTS
    options = dict(ydl_options(SITE, proxy), getcomments=True,
                   extractor_args={"youtube": {"max_comments": [str(limit)], "comment_sort": ["top"]}})
    info, label, text = extract(video_url(target), options, subtitle_picker)
    comments = [comment_post(None, item.get("author"), item.get("timestamp"), item.get("like_count"),
                             None if item.get("parent") in (None, "root") else item.get("parent"), item.get("text"))
                for item in (info.get("comments") or [])[:limit]]
    video = {"id": info.get("id"), "title": info.get("title"), "url": info.get("webpage_url"),
             "author": info.get("channel") or info.get("uploader"), "timestamp": info.get("timestamp"),
             "description": info.get("description") or "", "duration": info.get("duration"),
             "views": info.get("view_count"), "likes": info.get("like_count"),
             "comment_count": info.get("comment_count"), "tags": info.get("tags") or [],
             "chapters": [{"time": int(item.get("start_time") or 0), "title": item.get("title")}
                          for item in info.get("chapters") or []]}
    return build_topic(video, comments, label, text)


def status(proxy):
    """检查会话文件，并读一次探测视频确认能匿名或带会话访问。"""
    options = ydl_options(SITE, proxy)
    info, label, _ = extract(PROBE_VIDEO, options, subtitle_picker)
    return {"verified": bool(info.get("title")), "cookies": cookie_file(SITE).exists(), "probe_subtitle": label}


def parse_args():
    """解析命令行，命令与其他站脚本保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认依次取 FORUM_PROXY、~/.forum-browsing/config.json、HTTPS_PROXY")
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="与其他站兼容；本站不附带原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1)
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("targets", nargs="+", help="视频链接或 11 位 ID，最多 3 个")
    topic_parser.add_argument("--all", action="store_true", help=f"评论读到 {ALL_COMMENTS} 条（默认 {DEFAULT_COMMENTS}）")
    commands.add_parser("status")
    return parser.parse_args()


def execute(args, proxy):
    """按命令执行并返回结果。"""
    if args.command == "search":
        return search(args, proxy)
    if args.command == "status":
        return status(proxy)
    if len(args.targets) > MAX_TARGETS:
        raise VideoError("target_limit", f"一次最多 {MAX_TARGETS} 个视频")
    topics = []
    for target in args.targets:
        try:
            topics.append(read_topic(target, args, proxy))
        except VideoError as error:
            topics.append({"id": target, "error": error.kind, "detail": error.message})
    return {"topics": topics}


def main():
    """运行 CLI。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    args = parse_args()
    try:
        emit(execute(args, resolve_proxy(args.proxy)), args.output)
        return 0
    except VideoError as error:
        emit({"ok": False, "error": error.kind, "detail": error.message}, args.output)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
