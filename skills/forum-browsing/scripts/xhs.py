# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""小红书客户端：经本机 xiaohongshu-mcp 服务读取，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（关键词搜索，一页约 20 条）、topic（读笔记及评论，可多个）、feed（home 或 user:<用户ID>:<令牌>）。
笔记必须带 xsec_token，所以 topic 接收笔记链接（search/feed 输出的 url，或用户分享的链接）。
"""

import argparse
import json
import logging
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from common import STATE_ROOT, emit, require_writable, html_digest, local_time


SERVICE_DIR = Path(os.environ.get("XHS_MCP_DIR") or Path.home() / ".xiaohongshu-mcp")
# 上游发布的文件名后缀：Windows x64、macOS Apple Silicon、Linux x64
PLATFORM_SUFFIX = {"win32": "windows-amd64.exe", "darwin": "darwin-arm64"}.get(sys.platform, "linux-amd64")
SERVICE_EXE = SERVICE_DIR / f"xiaohongshu-mcp-{PLATFORM_SUFFIX}"
LOGIN_EXE = SERVICE_DIR / f"xiaohongshu-login-{PLATFORM_SUFFIX}"
COOKIES_FILE = SERVICE_DIR / "cookies.json"
RELEASES_URL = "https://github.com/xpzouying/xiaohongshu-mcp/releases"
SERVICE_HOST, SERVICE_PORT = "127.0.0.1", 18060
MCP_URL = f"http://{SERVICE_HOST}:{SERVICE_PORT}/mcp"
STATE_DIR = STATE_ROOT / "xhs"
# 首次启动时服务要下载自带的浏览器，所以等待时间放宽
START_TIMEOUT = 180
CALL_TIMEOUT = 300
# 小红书风控比论坛严：请求间隔更长，遇到验证页后全局冷却，避免多个任务接连撞上去
MIN_INTERVAL = 20
CHALLENGE_PAUSE = 1800
ALL_COMMENTS_LIMIT = 100
NOTE_PATH_PREFIXES = ("/explore/", "/discovery/item/", "/search_result/")
LOGGER = logging.getLogger("forum_browsing")


class ForumError(RuntimeError):
    """可汇报的服务、登录、风控或限流错误。"""


def ensure_service():
    """本机服务未运行时启动它（只监听 127.0.0.1）。"""
    def port_open():
        with socket.socket() as sock:
            sock.settimeout(1)
            return sock.connect_ex((SERVICE_HOST, SERVICE_PORT)) == 0
    if port_open():
        return
    if not SERVICE_EXE.exists():
        raise ForumError(f"未安装小红书服务：征得用户同意后从 {RELEASES_URL}/latest/download/ 下载 "
                         f"{SERVICE_EXE.name} 和 {LOGIN_EXE.name}，放到 {SERVICE_DIR}（命令见 references/setup.md），"
                         "再请用户扫码登录。")
    if sys.platform == "win32":
        detach = {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
    else:
        detach = {"start_new_session": True}
    LOGGER.info("正在启动小红书服务；首次启动会下载浏览器，可能需要几分钟。")
    with open(SERVICE_DIR / "server.log", "ab") as log_file:
        subprocess.Popen([str(SERVICE_EXE), f"-port={SERVICE_HOST}:{SERVICE_PORT}"], cwd=SERVICE_DIR,
                         env=dict(os.environ, COOKIES_PATH=str(COOKIES_FILE)), stdout=log_file, stderr=log_file,
                         **detach)
    deadline = time.time() + START_TIMEOUT
    while not port_open():
        if time.time() > deadline:
            raise ForumError(f"小红书服务启动超时，查看 {SERVICE_DIR / 'server.log'}")
        time.sleep(1)


def wait_for_request():
    """跨调用限速；风控冷却期内直接停止。"""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    target = STATE_DIR / "rate.json"
    data = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
    now = time.time()
    if data.get("blocked_until", 0) > now:
        raise ForumError(f"小红书风控冷却中，约 {int(data['blocked_until'] - now) // 60 + 1} 分钟后再用；"
                         "或请用户先在小红书官方页面完成验证。")
    time.sleep(max(0, MIN_INTERVAL - (now - data.get("last_request", 0))))
    target.write_text(json.dumps({"last_request": time.time()}), encoding="utf-8")


def record_challenge():
    """记录风控冷却，所有任务共同遵守。"""
    (STATE_DIR / "rate.json").write_text(json.dumps(
        {"last_request": time.time(), "blocked_until": time.time() + CHALLENGE_PAUSE}), encoding="utf-8")


def post_rpc(payload, session_id="", timeout=30):
    """向本机 MCP 服务发送一条 JSON-RPC，兼容普通 JSON 和 SSE 两种响应。"""
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    with urlopen(Request(MCP_URL, json.dumps(payload).encode(), headers), timeout=timeout) as response:
        body = response.read().decode("utf-8")
        session_id = response.headers.get("Mcp-Session-Id", session_id)
    if not body.strip():
        return session_id, {}
    if not body.lstrip().startswith("{"):
        body = [line[5:].strip() for line in body.splitlines() if line.startswith("data:")][-1]
    return session_id, json.loads(body)


def call_tool_text(name, arguments):
    """调用一个工具，返回 (是否出错, 文本结果)。"""
    wait_for_request()
    try:
        session_id, _ = post_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "forum-browsing", "version": "1"}}})
        post_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"}, session_id)
        _, reply = post_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                             "params": {"name": name, "arguments": arguments}}, session_id, CALL_TIMEOUT)
    except (URLError, TimeoutError) as error:
        raise ForumError(f"连接小红书服务失败（{type(error).__name__}）。") from None
    result = reply.get("result", {})
    return bool(result.get("isError")), (result.get("content") or [{}])[0].get("text", "")


def login_status():
    """核实服务端登录状态，只返回是否登录和用户名。"""
    is_error, text = call_tool_text("check_login_status", {})
    logged_in = not is_error and "已登录" in text and "未登录" not in text
    username = next((line.split(":", 1)[1].strip() for line in text.splitlines() if line.startswith("用户名")), None)
    return {"logged_in": logged_in, "username": username if logged_in else None}


def call_tool(name, arguments):
    """调用一个只读工具并解析结果；风控与登录问题转为明确的错误。"""
    is_error, text = call_tool_text(name, arguments)
    if not is_error and text.lstrip().startswith("{"):
        return json.loads(text)
    if any(word in text for word in ("验证", "captcha", "风控", "安全限制")):
        record_challenge()
        raise ForumError(f"小红书要求安全验证，已暂停 {CHALLENGE_PAUSE // 60} 分钟；请用户在小红书官方页面完成验证。"
                         f"原始提示：{text[:200]}")
    if "登录" in text:
        raise ForumError(f"小红书未登录或登录失效，请用户扫码：{login_hint()}。原始提示：{text[:200]}")
    raise ForumError(f"{name} 失败：{text[:300]}")


def login_hint():
    """扫码登录命令：登录工具读取 COOKIES_PATH 决定 Cookie 存放位置。"""
    if sys.platform == "win32":
        return f'在 PowerShell 运行 $env:COOKIES_PATH="{COOKIES_FILE}"; & "{LOGIN_EXE}"，用手机小红书扫码'
    return f'在终端运行 COOKIES_PATH="{COOKIES_FILE}" "{LOGIN_EXE}"，用手机小红书扫码'


def note_url(note_id, token, source="pc_search"):
    """可直接传给 topic 的笔记链接。"""
    return f"https://www.xiaohongshu.com/explore/{note_id}?xsec_token={token}&xsec_source={source}"


def parse_note_url(url):
    """从笔记链接取 (笔记 ID, xsec_token)；xhslink 短链先展开。"""
    if "xhslink.com" in url:
        with urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=30) as response:
            url = response.geturl()
    parts = urlsplit(url)
    note_id = next((parts.path[len(prefix):].strip("/").split("/")[0]
                    for prefix in NOTE_PATH_PREFIXES if parts.path.startswith(prefix)), "")
    token = parse_qs(parts.query).get("xsec_token", [""])[0]
    if not note_id or not token:
        raise ForumError(f"链接缺少笔记 ID 或 xsec_token，请用 search/feed 输出的 url 或完整分享链接：{url}")
    return note_id, token


def count(value):
    """小红书的计数字段可能是空串或「1.2万」，无法换算时返回 None。"""
    text = str(value or "").strip()
    if text.endswith("万"):
        return int(float(text[:-1]) * 10000)
    return int(text) if text.isdigit() else None


def digest_card(feed):
    """搜索结果或列表中的一条笔记。"""
    card = feed.get("noteCard") or {}
    user, interact = card.get("user") or {}, card.get("interactInfo") or {}
    comments = count(interact.get("commentCount"))
    return {
        "id": feed.get("id"), "title": card.get("displayTitle"),
        "url": note_url(feed.get("id"), feed.get("xsecToken")),
        "author": user.get("nickname"), "author_ref": f"user:{user.get('userId')}:{feed.get('xsecToken')}",
        "type": "视频" if card.get("type") == "video" else "图文",
        "posts_count": comments + 1 if comments is not None else None,
        "reactions": count(interact.get("likedCount")), "collects": count(interact.get("collectedCount")),
    }


def digest_comment(comment, number, reply_to):
    """一条评论或楼中楼回复。"""
    text, links, _ = html_digest(comment.get("content"))
    return {"n": number, "author": (comment.get("userInfo") or {}).get("nickname"),
            "time": local_time(comment["createTime"] / 1000) if comment.get("createTime") else None,
            "reactions": count(comment.get("likeCount")), "reply_to": reply_to, "text": text,
            "links": links, "images": len(comment.get("pictures") or []), "ip": comment.get("ipLocation")}


def read_note(url, read_all, raw):
    """读取一篇笔记的正文与评论；read_all 时加载全部一级评论并展开回复。"""
    note_id, token = parse_note_url(url)
    arguments = {"feed_id": note_id, "xsec_token": token}
    if read_all:
        arguments.update(load_all_comments=True, limit=ALL_COMMENTS_LIMIT, click_more_replies=True)
    data = call_tool("get_feed_detail", arguments).get("data", {})
    note, comments = data.get("note", {}), data.get("comments") or {}
    user, interact = note.get("user") or {}, note.get("interactInfo") or {}
    posts = [{"n": 1, "author": user.get("nickname"),
              "time": local_time(note["time"] / 1000) if note.get("time") else None,
              "reactions": count(interact.get("likedCount")), "reply_to": None,
              "text": (note.get("title") or "") + "\n" + (note.get("desc") or ""), "links": [],
              "images": len(note.get("imageList") or []), "ip": note.get("ipLocation")}]
    for comment in comments.get("list", []):
        posts.append(digest_comment(comment, len(posts) + 1, None))
        parent = posts[-1]["n"]
        for reply in comment.get("subComments") or []:
            posts.append(digest_comment(reply, len(posts) + 1, parent))
    total = count(interact.get("commentCount"))
    result = {
        "id": note_id, "title": note.get("title"), "url": note_url(note_id, token),
        "created": posts[0]["time"], "tags": [], "type": "视频" if note.get("type") == "video" else "图文",
        "author_ref": f"user:{user.get('userId')}:{token}", "collects": count(interact.get("collectedCount")),
        "posts_count": total + 1 if total is not None else None, "read_count": len(posts), "missing_post_ids": [],
        "complete": total is not None and len(posts) - 1 >= total and not comments.get("hasMore"),
        "related": [], "posts": posts,
    }
    if raw:
        result["raw"] = data
    return result


def search(args):
    """关键词搜索；小红书只返回一页，has_more 无法得知。"""
    filters = {key: value for key, value in (("sort_by", args.sort), ("publish_time", args.time),
                                              ("note_type", args.type)) if value}
    arguments = {"keyword": args.query, **({"filters": filters} if filters else {})}
    data = call_tool("search_feeds", arguments)
    result = {"query": args.query, "page": 1, "has_more": None,
              "topics": [digest_card(feed) for feed in data.get("feeds", []) if feed.get("modelType") == "note"]}
    if args.raw:
        result["raw"] = data
    return result


def read_feeds(feeds):
    """首页推荐，或某个作者主页的笔记列表。"""
    results = {}
    for feed in feeds:
        if feed == "home":
            data = call_tool("list_feeds", {})
            results[feed] = [digest_card(item) for item in data.get("feeds", [])]
            continue
        kind, _, rest = feed.partition(":")
        user_id, _, token = rest.partition(":")
        if kind != "user" or not user_id or not token:
            raise ForumError(f"不支持的列表：{feed}；用 home，或 search/topic 输出的 author_ref")
        data = call_tool("user_profile", {"user_id": user_id, "xsec_token": token})
        basic = data.get("userBasicInfo") or {}
        results[feed] = {"author": basic.get("nickname"), "desc": basic.get("desc"),
                         "stats": {item.get("name"): item.get("count") for item in data.get("interactions") or []},
                         "notes": [digest_card(item) for item in data.get("feeds", [])]}
    return {"feeds": results}


def parse_args():
    """解析命令行，命令与 linuxdo.py 保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="附带服务原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--sort", choices=["综合", "最新", "最多点赞", "最多评论", "最多收藏"])
    search_parser.add_argument("--time", choices=["不限", "一天内", "一周内", "半年内"])
    search_parser.add_argument("--type", choices=["不限", "视频", "图文"])
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("urls", nargs="+", help="笔记链接（search/feed 输出的 url 或分享链接）")
    topic_parser.add_argument("--all", action="store_true", help="加载全部一级评论并展开回复（较慢）")
    commands.add_parser("feed").add_argument("feeds", nargs="*", default=["home"],
                                             help="home，或 user:<用户ID>:<令牌>（取自 author_ref）")
    commands.add_parser("status")
    return parser.parse_args()


def main():
    """运行 CLI；只调用读取类工具，不点赞、不评论、不发布。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    args = parse_args()
    if not require_writable(STATE_DIR, args.output):
        return 2
    try:
        ensure_service()
        if args.command == "search":
            result = search(args)
        elif args.command == "topic":
            result = {"topics": [read_note(url, args.all, args.raw) for url in args.urls]}
        elif args.command == "status":
            result = login_status()
        else:
            result = read_feeds(args.feeds)
        emit(result, args.output)
        return 0
    except ForumError as error:
        LOGGER.error("%s", error)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
