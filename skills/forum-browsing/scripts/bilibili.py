# /// script
# requires-python = ">=3.10"
# dependencies = ["yt-dlp==2026.11.23", "qrcode==8.2"]
# ///
"""B 站客户端：搜索视频，读视频简介、字幕和热门评论，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（站内视频搜索）、topic（读视频，可多个）、cover（取封面，可下载）、status（检查登录）、login（用户扫码登录）。
元信息、搜索和评论走 B 站网页接口；字幕由 yt-dlp 取（它处理接口签名）。B 站是国内站，默认不走代理。
"""

import argparse
from html import unescape
import json
import logging
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import URLError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from common import emit, require_writable
from video_common import (ALL_COMMENTS, DEFAULT_COMMENTS, MAX_TARGETS, VideoError, build_topic,
                          comment_post, cookie_file, extract, load_cookies, protect_dir, search_item,
                          ydl_options)


SITE = "bilibili"
API = "https://api.bilibili.com"
HOME = "https://www.bilibili.com/"
QR_GENERATE = "https://passport.bilibili.com/x/passport-login/web/qrcode/generate"
QR_POLL = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll"
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                         "(KHTML, like Gecko) Chrome/131.0 Safari/537.36", "Referer": HOME}
REQUEST_TIMEOUT = 20
ATTEMPTS = 3
RETRY_DELAY = 2
COMMENT_PAGE_SIZE = 20
COMMENT_PAGE_DELAY = 1
LOGIN_TIMEOUT = 180
POLL_INTERVAL = 2
BV_PATTERN = re.compile(r"BV[0-9A-Za-z]{10}")
EM_TAG = re.compile(r"</?em[^>]*>")
# 接口错误码：-412/-352 风控，-101 未登录，-404/62002/62004 视频不存在或不可见
API_ERRORS = {-412: "blocked", -352: "blocked", -101: "login_required",
              -404: "not_found", 62002: "not_found", 62004: "not_found"}
LOGGER = logging.getLogger("forum_browsing")


class Client:
    """带本机会话 Cookie 的 HTTP 客户端；网络偶发断连时重试。"""

    def __init__(self, proxy):
        self.jar = load_cookies(SITE)
        handlers = [ProxyHandler({"http": proxy, "https": proxy} if proxy else {}), HTTPCookieProcessor(self.jar)]
        self.opener = build_opener(*handlers)

    @property
    def logged_in(self):
        return any(cookie.name == "SESSDATA" for cookie in self.jar)

    def get(self, url, params=None, binary=False):
        """GET 并返回响应文本（binary 时返回字节）；连续失败后报 network。"""
        full_url = url + ("?" + urlencode(params) if params else "")
        for attempt in range(ATTEMPTS):
            try:
                with self.opener.open(Request(full_url, headers=HEADERS), timeout=REQUEST_TIMEOUT) as response:
                    body = response.read()
                    return body if binary else body.decode("utf-8", "replace")
            except (URLError, TimeoutError, ConnectionError) as error:
                if attempt + 1 == ATTEMPTS:
                    raise VideoError("network", f"{type(error).__name__}，已重试 {ATTEMPTS} 次") from None
                time.sleep(RETRY_DELAY)

    def api(self, url, params=None):
        """调用返回 {code, data} 的接口，按错误码归类。"""
        payload = json.loads(self.get(url, params))
        code = payload.get("code")
        if code == 0:
            return payload.get("data") or {}
        kind = API_ERRORS.get(code, "request_failed")
        raise VideoError(kind, f"B 站接口返回 {code}：{payload.get('message')}")

    def ensure_visitor(self):
        """匿名访问前先打开首页拿 buvid3，否则搜索等接口会被风控拦截。"""
        if not any(cookie.name == "buvid3" for cookie in self.jar):
            self.get(HOME)


def parse_target(client, target):
    """从 BV 号、视频链接或 b23.tv 短链得到 (BV 号, 分 P 序号)。"""
    text = target.strip()
    if "b23.tv" in text:
        url = text if "://" in text else f"https://{text}"
        with client.opener.open(Request(url, headers=HEADERS, method="HEAD"), timeout=REQUEST_TIMEOUT) as response:
            text = response.geturl()
    match = BV_PATTERN.search(text)
    if not match:
        raise VideoError("bad_input", f"认不出 BV 号：{target}")
    page = parse_qs(urlparse(text).query).get("p", ["1"])[0]
    return match.group(0), int(page) if page.isdigit() else 1


def search(client, args):
    """站内视频搜索，每页 20 条。"""
    client.ensure_visitor()
    data = client.api(f"{API}/x/web-interface/search/type",
                      {"search_type": "video", "keyword": args.query, "page": args.page, "order": args.order})
    topics = []
    # 没有 BV 号的是课程等非普通视频条目，topic 读不了，跳过
    for item in (entry for entry in data.get("result") or [] if entry.get("bvid")):
        topics.append(search_item(
            item.get("bvid"), unescape(EM_TAG.sub("", item.get("title") or "")),
            f"https://www.bilibili.com/video/{item.get('bvid')}", item.get("author"), item.get("pubdate"),
            item.get("review"), unescape(item.get("description") or ""),
            duration=item.get("duration"), views=item.get("play"), danmaku=item.get("video_review")))
    return {"query": args.query, "page": args.page, "source": "B 站站内搜索",
            "has_more": args.page < (data.get("numPages") or 0), "topics": topics}


def subtitle_picker(info):
    """优先 UP 主上传的字幕，其次中文 AI 字幕，再其次其他语言的 AI 字幕；弹幕不算字幕。"""
    tracks = {lang: entries for lang, entries in (info.get("subtitles") or {}).items() if lang != "danmaku"}
    ordered = sorted(tracks, key=lambda lang: (lang.startswith("ai-"), not lang.startswith(("ai-zh", "zh"))))
    for lang in ordered:
        entry = next((item for item in tracks[lang] if item.get("data") or item.get("url")), None)
        if entry:
            return ("AI 字幕" if lang.startswith("ai-") else "UP 主字幕") + f"（{lang}）", entry
    return "无字幕", None


def read_comments(client, aid, limit):
    """按热度读评论（含每条下的前几条回复），最多 limit 条。"""
    posts, page = [], 1
    while len(posts) < limit:
        data = client.api(f"{API}/x/v2/reply",
                          {"oid": aid, "type": 1, "sort": 1, "ps": COMMENT_PAGE_SIZE, "pn": page})
        replies = data.get("replies") or []
        for reply in replies:
            for item in [reply] + (reply.get("replies") or []):
                parent = item.get("parent") or None
                posts.append(comment_post(None, (item.get("member") or {}).get("uname"), item.get("ctime"),
                                          item.get("like"), parent,
                                          (item.get("content") or {}).get("message")))
        if not replies or len(replies) < COMMENT_PAGE_SIZE:
            break
        page += 1
        time.sleep(COMMENT_PAGE_DELAY)
    return posts[:limit]


def fetch_transcript(bvid, page, proxy):
    """经 yt-dlp 取字幕；失败时不影响简介和评论，返回失败原因作为来源说明。"""
    url = f"https://www.bilibili.com/video/{bvid}/?p={page}"
    try:
        _, label, text = extract(url, ydl_options(SITE, proxy), subtitle_picker)
        return label, text
    except VideoError as error:
        return f"未取得（{error.kind}）", ""


def read_topic(client, target, args):
    """读一个视频：元信息、简介、字幕和热门评论。"""
    bvid, page = parse_target(client, target)
    client.ensure_visitor()
    view = client.api(f"{API}/x/web-interface/view", {"bvid": bvid})
    stat = view.get("stat") or {}
    pages = view.get("pages") or []
    part = pages[page - 1] if 0 < page <= len(pages) else {}
    label, text = fetch_transcript(bvid, page, args.proxy)
    limit = ALL_COMMENTS if args.all else DEFAULT_COMMENTS
    video = {"id": bvid, "title": view.get("title") + (f" / P{page} {part.get('part')}" if len(pages) > 1 else ""),
             "url": f"https://www.bilibili.com/video/{bvid}" + (f"?p={page}" if page > 1 else ""),
             "author": (view.get("owner") or {}).get("name"), "timestamp": view.get("pubdate"),
             "description": view.get("desc") or "", "duration": part.get("duration") or view.get("duration"),
             "views": stat.get("view"), "likes": stat.get("like"), "comment_count": stat.get("reply"),
             "cover": view.get("pic"), "tags": [view.get("tname")] if view.get("tname") else []}
    result = build_topic(video, read_comments(client, view.get("aid"), limit), label, text)
    result["danmaku"] = stat.get("danmaku")
    if not client.logged_in:
        result["note"] = "未登录：B 站只返回少量评论，字幕多数拿不到；由用户运行 login 扫码登录"
    return result


def read_cover(client, target, save_dir):
    """取一个视频的封面地址；给了目录就下载到 目录/BV号.扩展名。"""
    bvid, _ = parse_target(client, target)
    client.ensure_visitor()
    view = client.api(f"{API}/x/web-interface/view", {"bvid": bvid})
    cover = (view.get("pic") or "").replace("http://", "https://", 1)
    result = {"id": bvid, "title": view.get("title"), "url": f"https://www.bilibili.com/video/{bvid}",
              "cover": cover}
    if save_dir and cover:
        save_dir.mkdir(parents=True, exist_ok=True)
        path = save_dir / f"{bvid}{Path(urlparse(cover).path).suffix or '.jpg'}"
        path.write_bytes(client.get(cover, binary=True))
        result["file"] = str(path.resolve())
    return result


def status(client):
    """检查本机会话是否已登录（不登录也能搜索和读简介）。"""
    try:
        data = client.api(f"{API}/x/web-interface/nav")
    except VideoError as error:
        # 未登录时该接口返回 -101，说明网络可达，只是没有会话
        if error.kind != "login_required":
            raise
        data = {}
    return {"logged_in": bool(data.get("isLogin")), "username": data.get("uname"),
            "session_file": str(cookie_file(SITE)) if cookie_file(SITE).exists() else None}


def show_qr(url):
    """在终端打印二维码，同时存一份 SVG 并打开，终端字体显示不全时扫图片。"""
    import qrcode
    import qrcode.image.svg

    code = qrcode.QRCode(border=1)
    code.add_data(url)
    code.print_ascii(invert=True)
    image_path = cookie_file(SITE).parent / "login-qr.svg"
    qrcode.make(url, image_factory=qrcode.image.svg.SvgPathImage).save(str(image_path))
    LOGGER.info("二维码图片：%s", image_path)
    if os.name == "nt":
        os.startfile(image_path)
    return image_path


def login(client):
    """由用户用手机 B 站扫码登录，会话保存到本机；不经过聊天。"""
    if not sys.stdin.isatty():
        raise VideoError("interactive_required", "请由用户在本机终端运行 login，用手机 B 站扫码")
    protect_dir(cookie_file(SITE).parent)
    data = client.api(QR_GENERATE)
    image_path = show_qr(data["url"])
    LOGGER.info("用手机 B 站扫码并确认登录，%s 秒内有效。", LOGIN_TIMEOUT)
    try:
        deadline = time.time() + LOGIN_TIMEOUT
        while time.time() < deadline:
            time.sleep(POLL_INTERVAL)
            poll = client.api(QR_POLL, {"qrcode_key": data["qrcode_key"]})
            if poll.get("code") == 0:
                client.jar.save(ignore_discard=True, ignore_expires=True)
                return {"saved": True, "next": "运行 status 确认登录；会话保存在本机"}
            if poll.get("code") == 86038:
                raise VideoError("qr_expired", "二维码已过期，重新运行 login")
        raise VideoError("timeout", f"{LOGIN_TIMEOUT} 秒内没有完成扫码")
    finally:
        image_path.unlink(missing_ok=True)


def parse_args():
    """解析命令行，命令与其他站脚本保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认不走代理（B 站是国内站）；只在必须时指定")
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="与其他站兼容；本站不附带原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1)
    search_parser.add_argument("--order", choices=["totalrank", "pubdate", "click", "dm"], default="totalrank",
                               help="totalrank 综合，pubdate 最新，click 播放多，dm 弹幕多")
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("targets", nargs="+", help="BV 号、视频链接或 b23.tv 短链，最多 3 个")
    topic_parser.add_argument("--all", action="store_true", help=f"评论读到 {ALL_COMMENTS} 条（默认 {DEFAULT_COMMENTS}）")
    cover_parser = commands.add_parser("cover")
    cover_parser.add_argument("targets", nargs="+", help="BV 号、视频链接或 b23.tv 短链")
    cover_parser.add_argument("--save", type=Path, help="把封面图下载到这个目录，文件名为 BV 号")
    commands.add_parser("status")
    commands.add_parser("login")
    return parser.parse_args()


def execute(client, args):
    """按命令执行并返回结果。"""
    if args.command == "search":
        return search(client, args)
    if args.command == "status":
        return status(client)
    if args.command == "login":
        if not require_writable(cookie_file(SITE).parent.parent, args.output):
            raise SystemExit(2)
        return login(client)
    if args.command == "cover":
        covers = []
        for target in args.targets:
            try:
                covers.append(read_cover(client, target, args.save))
            except VideoError as error:
                covers.append({"id": target, "error": error.kind, "detail": error.message})
        return {"covers": covers}
    if len(args.targets) > MAX_TARGETS:
        raise VideoError("target_limit", f"一次最多 {MAX_TARGETS} 个视频")
    topics = []
    for target in args.targets:
        try:
            topics.append(read_topic(client, target, args))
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
    client = Client(args.proxy)
    try:
        emit(execute(client, args), args.output)
        return 0
    except VideoError as error:
        emit({"ok": False, "error": error.kind, "detail": error.message}, args.output)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
