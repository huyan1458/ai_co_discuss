# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""从 Arctic Shift 公开归档读取 Reddit，使用本机公共代理配置。"""

import argparse
from datetime import date, timedelta
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import ProxyHandler, Request, build_opener

from common import emit, excerpt, local_time, resolve_proxy

API = "https://arctic-shift.photon-reddit.com/api/"
SOURCE = "Arctic Shift 归档（延迟约 36 小时）"
PAGE_SIZE = 25
# 大版块不限时间做全文搜索会被归档服务判超时（422 "Timeout"），默认只搜最近 30 天
DEFAULT_SEARCH_DAYS = 30
TIMEOUT = 30
POST_ID = re.compile(r"^[a-z0-9]{1,10}$")
COMMENTS_PATH = re.compile(r"/comments/([a-z0-9]{1,10})(?:/|$)")
URL_PATTERN = re.compile(r"https?://[^\s)\]>]+")


def fetch(client, endpoint, **params):
    """请求一次归档端点；网络或源站错误直接交给调用方。"""
    query = urlencode({k: v for k, v in params.items() if v is not None})
    request = Request(API + endpoint + "?" + query, headers={"User-Agent": "forum-browsing/1.0"})
    with client.open(request, timeout=TIMEOUT) as response:
        payload = json.load(response)
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        raise RuntimeError("归档响应缺少数据列表")
    return payload["data"]


def summary(item):
    """提取站内讨论链接、正文摘要和归档时的互动数。"""
    count = item.get("num_comments")
    return {"id": item["id"], "title": item["title"],
            "url": "https://www.reddit.com/comments/" + item["id"],
            "created": local_time(item.get("created_utc")), "author": item.get("author"),
            "tags": ["r/" + item["subreddit"]], "reactions": item.get("score"),
            "posts_count": count + 1 if count is not None else None,
            "link": None if item.get("is_self") else item.get("url"),
            "summary": excerpt(item.get("selftext") or "")}


def search(client, args):
    """查询指定版块的标题和正文，按创建时间倒序分页。"""
    end = PAGE_SIZE * args.page
    after = args.after or (date.today() - timedelta(days=DEFAULT_SEARCH_DAYS)).isoformat()
    data = fetch(client, "posts/search", query=args.query, subreddit=args.sub.removeprefix("r/"),
                 after=after, before=args.before, sort="desc", limit=end + 1)
    return {"query": args.query, "page": args.page, "after": after, "has_more": len(data) > end,
            "topics": [summary(row) for row in data[end - PAGE_SIZE:end]]}


def floor(item, number, parent):
    """映射正文或评论及其父楼号。"""
    body = item.get("body") or item.get("selftext") or ""
    links = URL_PATTERN.findall(body)
    if parent is None and not item.get("is_self") and item.get("url"):
        links.append(item["url"])
    return {"n": number, "reply_to": parent, "author": item.get("author"),
            "time": local_time(item.get("created_utc")), "reactions": item.get("score"),
            "text": body, "links": list(dict.fromkeys(links)), "images": int(item.get("post_hint") == "image")}


def discussion(client, ref, limit):
    """取归档帖子和评论树，按父子顺序编号。"""
    post_id = post_id_of(ref)
    rows = fetch(client, "posts/ids", ids=post_id)
    if not rows:
        return {"id": post_id, "error": "归档未收录该帖"}
    root = rows[0]
    tree = fetch(client, "comments/tree", link_id="t3_" + post_id, limit=limit,
                 start_depth=limit, start_breadth=limit)
    posts = [floor(root, 1, None)]
    stack = [(node, 1) for node in reversed(tree)]
    collapsed = False
    while stack:
        node, parent = stack.pop()
        if node.get("kind") == "more" or len(posts) > limit:
            collapsed = True
            continue
        item = node.get("data", node)
        if "body" not in item:
            raise RuntimeError("评论树格式不符")
        number = len(posts) + 1
        posts.append(floor(item, number, parent))
        children = item.get("replies") or []
        if isinstance(children, dict):
            children = children["data"]["children"]
        stack.extend((child, number) for child in reversed(children))
    topic = summary(root)
    return topic | {"posts": posts, "read_count": len(posts),
                    "complete": not collapsed and topic["posts_count"] == len(posts)}


def post_id_of(target):
    """接受帖子 ID、帖子链接或 redd.it 短链。"""
    text = target.strip()
    if POST_ID.match(text):
        return text
    parsed = urlparse(text if "://" in text else "https://" + text)
    host = parsed.hostname or ""
    match = COMMENTS_PATH.search(parsed.path)
    if (host == "reddit.com" or host.endswith(".reddit.com")) and match:
        return match.group(1)
    if host == "redd.it" and POST_ID.match(parsed.path.strip("/")):
        return parsed.path.strip("/")
    raise ValueError(f"认不出 Reddit 帖子链接或 ID：{target}")


def main():
    """运行 search、topic 或 feed，将结果输出到终端或指定文件。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--proxy")
    parser.add_argument("--output")
    commands = parser.add_subparsers(dest="command", required=True)
    query = commands.add_parser("search")
    query.add_argument("query")
    query.add_argument("--sub", required=True, help="必填版块；归档不支持全站关键词搜索")
    query.add_argument("--page", type=int, choices=(1, 2, 3), default=1)
    query.add_argument("--after", help=f"起始日期，如 2025-01-01；默认最近 {DEFAULT_SEARCH_DAYS} 天")
    query.add_argument("--before", help="结束日期")
    topic = commands.add_parser("topic")
    topic.add_argument("targets", nargs="+")
    topic.add_argument("--all", action="store_true")
    commands.add_parser("feed").add_argument("feeds", nargs="+")
    args = parser.parse_args()
    proxy = resolve_proxy(args.proxy)
    client = build_opener(ProxyHandler({"https": proxy, "http": proxy} if proxy else {}))
    try:
        if args.command == "search":
            result = search(client, args)
        elif args.command == "topic":
            result = {"topics": [discussion(client, ref, 200 if args.all else 50) for ref in args.targets]}
        else:
            feeds = {}
            for name in args.feeds:
                if not re.fullmatch(r"r/[A-Za-z0-9_]+", name):
                    raise ValueError("feed 需要 r/<版块>")
                rows = fetch(client, "posts/search", subreddit=name[2:], sort="desc", limit=PAGE_SIZE)
                feeds[name] = [summary(row) for row in rows]
            result = {"feeds": feeds}
    except HTTPError as error:
        kind = "bad_input" if error.code in (400, 422) else "unavailable"
        message = f"归档 HTTP {error.code}"
        if b"1033" in error.read(16384):
            message += "（Cloudflare 1033，源站不可用）"
        if error.code == 422:
            message += "，多半是归档查询超时：缩小 --after/--before 日期范围，隔几十秒再试，不要连续请求"
        result = {"ok": False, "error_type": kind, "message": message}
    except (URLError, TimeoutError, RuntimeError, json.JSONDecodeError) as error:
        result = {"ok": False, "error_type": "unavailable", "message": str(error)}
    except ValueError as error:
        result = {"ok": False, "error_type": "bad_input", "message": str(error)}
    emit(result | {"source": SOURCE}, args.output)
    return 2 if result.get("ok") is False else 0


if __name__ == "__main__":
    raise SystemExit(main())
