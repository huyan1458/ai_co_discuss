# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""读取即刻网页自身展示数据所用的响应。"""

import argparse
import re
import time
from urllib.parse import urlencode

from browser_common import Capture, Site
from common import STATE_ROOT, emit, excerpt, local_time, resolve_proxy

ORIGIN = "https://web.okjike.com"
API_HOST = "api.ruguoapp.com"
SEARCH = "/1.0/search/integrate"
DETAIL = "/1.0/originalPosts/get"
COMMENTS = ("/1.0/comments/list", "/1.0/comments/listPrimary")
STATUS_QUERY = "即刻"
SITE = Site(name="即刻", state_dir=STATE_ROOT / "jike", base_url=ORIGIN)
CAPTURE_SECONDS = 18
LOGIN_TIMEOUT = 600


def capture(page, path, endpoints):
    """只收集当前页面发出的指定业务请求，不读取认证头。"""
    with Capture(page, endpoints, host=API_HOST) as captured:
        SITE.wait_for_request()
        page.goto(ORIGIN + path, wait_until="domcontentloaded")
        deadline = time.monotonic() + CAPTURE_SECONDS
        while time.monotonic() < deadline:
            arrived = {key for key, items in captured.responses.items() if items}
            if arrived and (DETAIL not in endpoints or DETAIL in arrived and arrived.intersection(COMMENTS)):
                break
            if "/login" in page.url and SEARCH in endpoints:
                raise RuntimeError("need_login")
            page.wait_for_timeout(250)
        result = {}
        for key, items in captured.responses.items():
            if not items:
                continue
            response = items[-1]
            if response.status == 429:
                SITE.record_rate_limit(response.headers)
            if response.status == 401:
                raise RuntimeError("need_login")
            if response.status >= 400:
                raise RuntimeError(f"{key} HTTP {response.status}")
            result[key] = response.json()
        return result


def digest(item):
    """提取动态或评论的公开字段。"""
    return {"id": item["id"], "author": (item.get("user") or {}).get("screenName"),
            "text": item.get("content", ""), "created_at": local_time(item.get("createdAt"))}


def summary(item):
    """将原创动态转换为话题摘要，即刻无独立标题时取正文首行。"""
    content = item.get("content") or ""
    count = item.get("commentCount")
    title = next((line.strip() for line in content.splitlines() if line.strip()), "")
    return digest(item) | {"title": excerpt(title) or "即刻动态", "summary": excerpt(content),
                           "replies": count, "posts_count": None if count is None else 1 + count,
                           "created": local_time(item.get("createdAt")),
                           "url": ORIGIN + "/originalPosts/" + item["id"]}


def floor(item, number, parent):
    """提取一层的正文、互动数、引用楼号和媒体信息。"""
    return digest(item) | {"n": number, "time": local_time(item.get("createdAt")),
                           "reactions": item.get("likeCount"), "reply_to": parent,
                           "links": [item["linkInfo"]["linkUrl"]] if
                           (item.get("linkInfo") or {}).get("linkUrl") else [],
                           "images": len(item.get("pictures") or [])}


def session_status(page):
    """受保护搜索返回有效列表时确认登录，其他错误保留原始分类。"""
    try:
        result = capture(page, "/search?" + urlencode({"q": STATUS_QUERY}), {SEARCH})
    except RuntimeError as error:
        if str(error) == "need_login":
            return {"logged_in": False}
        raise
    if not isinstance(result.get(SEARCH, {}).get("data"), list):
        raise RuntimeError("未取得搜索响应，无法确认会话状态")
    return {"logged_in": True}


def read(page, args):
    """执行一次搜索，或按 ID 读取动态及首屏评论。"""
    if args.command == "search":
        result = capture(page, "/search?" + urlencode({"q": args.query}), {SEARCH})
        data = result.get(SEARCH, {}).get("data")
        if not isinstance(data, list):
            raise RuntimeError("未取得站内搜索响应")
        topics = []
        for item in data:
            if item.get("type") == "ORIGINAL_POST":
                topic = summary(item)
                topic["hits"] = [{"n": 1, "author": topic["author"], "reactions": item.get("likeCount"),
                                  "blurb": topic["summary"]}]
                topics.append(topic)
        return {"query": args.query, "source": "即刻站内搜索", "page": 1,
                "topics": topics, "has_more": bool(result[SEARCH].get("loadMoreKey"))}
    topics = []
    for post_id in args.ids:
        if not re.fullmatch("[a-fA-F0-9]{24}", post_id):
            raise ValueError("请输入 24 位动态 ID")
        result = capture(page, "/originalPosts/" + post_id, {DETAIL, *COMMENTS})
        item = result.get(DETAIL, {}).get("data")
        if not item or item.get("id") != post_id:
            raise RuntimeError("未取得对应动态详情")
        comments = next((result[k] for k in COMMENTS if k in result), {})
        entries = comments.get("data") or []
        numbers = {comment["id"]: index for index, comment in enumerate(entries, start=2)}
        posts = [floor(item, 1, None)]
        for comment in entries:
            parent = comment.get("replyToComment") or {}
            parent_n = numbers.get(parent.get("id")) if isinstance(parent, dict) and parent else None
            posts.append(floor(comment, numbers[comment["id"]], parent_n if parent else 1))
        topic = summary(item)
        topics.append(topic | {"posts": posts, "read_count": len(posts),
                               "complete": len(posts) == topic["posts_count"] and not comments.get("loadMoreKey")})
    return {"topics": topics}


def main():
    """打开本站独立 Chrome 配置，运行用户指定命令。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login")
    commands.add_parser("status")
    commands.add_parser("search").add_argument("query")
    commands.add_parser("topic").add_argument("ids", nargs="+")
    args = parser.parse_args()
    try:
        SITE.check_cooldown(manual=args.command == "login")
        with SITE.session_lock(), SITE.browser_session(
                SITE.state_dir / "chrome", resolve_proxy(None), visible=args.command == "login") as session:
            page = session.context.new_page()
            if args.command in ("login", "status"):
                result = session_status(page)
                if args.command == "login" and not result["logged_in"]:
                    if "/login" not in page.url:
                        page.goto(ORIGIN + "/login", wait_until="domcontentloaded")
                    page = SITE.wait_for_login(session, page,
                        lambda current: current if current.url.startswith(ORIGIN + "/")
                        and "/login" not in current.url else None, LOGIN_TIMEOUT)
                    result = session_status(page)
            else:
                result = read(page, args)
        emit({"ok": True, **result}, args.output)
    except Exception as error:
        emit({"ok": False, "error": str(error)}, args.output)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
