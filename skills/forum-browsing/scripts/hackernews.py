# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""用 Algolia 公开接口读取 Hacker News。"""

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from common import emit, excerpt, html_digest, local_time, resolve_proxy

BASE = "https://hn.algolia.com/api/v1"
USER_AGENT = "forum-browsing/1.0 (Hacker News channel)"
TIMEOUT = 20
HN_ITEM = "https://news.ycombinator.com/item?id={id}"

class HnError(RuntimeError):
    """接口或参数错误，调用方按失败处理。"""


def _get(client, path, params=None):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    last = None
    for attempt in range(2):
        try:
            with client.open(req, timeout=TIMEOUT) as resp:
                raw = resp.read().decode("utf-8", "replace")
            return json.loads(raw)
        except urllib.error.HTTPError as exc:
            last = exc
            if exc.code in (429, 403):
                raise HnError("接口限流或拒绝访问（HTTP %d），稍后再试，不要连续重试" % exc.code)
            if exc.code == 404:
                raise HnError("条目不存在（HTTP 404）")
            if exc.code < 500:
                raise HnError("接口返回 HTTP %d：%s" % (exc.code, _short_error(exc)))
            time.sleep(1.5 + attempt)
        except urllib.error.URLError as exc:
            last = exc
            time.sleep(1.5 + attempt)
    raise HnError("请求失败：%s" % last)


def _short_error(exc):
    try:
        body = exc.read().decode("utf-8", "replace")
    except Exception:
        return ""
    return body[:200].strip()


def _summary(hit):
    item_id = hit["objectID"]
    return {"id": item_id, "title": hit.get("title"), "url": HN_ITEM.format(id=item_id),
            "author": hit.get("author"), "created": local_time(hit.get("created_at")),
            "replies": hit.get("num_comments"), "points": hit.get("points"),
            "external_url": hit.get("url"), "excerpt": excerpt(html_digest(hit.get("story_text"))[0])}


def _discussion(root, args):
    posts = []
    total = 0
    complete = True
    stack = [(root, 0, None)]
    while stack:
        node, depth, parent = stack.pop()
        total += 1
        number = None
        if depth == 0 or (depth <= args.depth and len(posts) <= args.max_posts):
            text, links, images = html_digest(node.get("text"))
            if depth == 0 and node.get("url") and node["url"] not in links:
                links.append(node["url"])
            if depth and args.max_chars > 0 and len(text) > args.max_chars:
                text = text[:args.max_chars - 1] + "…"
                complete = False
            number = len(posts) + 1
            posts.append({"n": number, "author": node.get("author"), "time": local_time(node.get("created_at")),
                          "reactions": node.get("points"), "reply_to": parent, "text": text,
                          "links": links, "images": images})
        stack.extend((child, depth + 1, number) for child in reversed(node.get("children") or []))
    result = {"id": str(root["id"]), "title": root.get("title"), "url": HN_ITEM.format(id=root["id"]),
              "created": posts[0]["time"], "posts_count": total, "read_count": len(posts),
              "complete": complete and total == len(posts), "posts": posts}
    if args.raw:
        result["raw"] = root
    return result


def _item_id(client, ref):
    ref = (ref or "").strip()
    m = re.search(r"[?&]id=(\d+)", ref)
    if m:
        return m.group(1)
    if ref.isdigit():
        return ref
    if ref.startswith("http"):
        data = _get(client,
            "/search",
            {
                "query": ref,
                "tags": "story",
                "restrictSearchableAttributes": "url",
                "hitsPerPage": 1,
            },
        )
        hits = data.get("hits") or []
        if hits:
            return str(hits[0].get("objectID"))
        raise HnError("没有找到这条链接对应的讨论：%s" % ref)
    raise HnError("参数应是条目 ID（如 45358980）或 news.ycombinator.com/item?id=... 链接")


def _listing(client, args):
    limit = max(1, min(args.limit, 1000))
    if args.cmd == "feed":
        data = _get(client, "/search", {"tags": "front_page", "hitsPerPage": limit})
        result = {"feeds": {"top": [_summary(hit) for hit in data["hits"]]}}
    else:
        page = max(0, args.page)
        params = {"tags": "story", "query": args.query, "hitsPerPage": limit, "page": page}
        data = _get(client, "/search_by_date" if args.sort == "date" else "/search", params)
        result = {"query": args.query, "page": page, "source": "Algolia HN Search",
                  "has_more": page + 1 < data["nbPages"], "topics": [_summary(hit) for hit in data["hits"]]}
    if args.raw:
        result["raw"] = data
    return result


def build_parser():
    parser = argparse.ArgumentParser(
        prog="hackernews.py", description="Hacker News 渠道（Algolia 公开接口，免登录）"
    )
    parser.add_argument("--output")
    parser.add_argument("--raw", action="store_true")
    parser.add_argument("--proxy")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--pretty", action="store_true", help="缩进输出，便于人工查看")

    sub = parser.add_subparsers(dest="cmd", required=True)

    p_search = sub.add_parser("search", parents=[common], help="搜索帖子")
    p_search.add_argument("query")
    p_search.add_argument("--limit", type=int, default=20, help="返回条数，默认 20")
    p_search.add_argument("--page", type=int, default=0, help="分页，从 0 起")
    p_search.add_argument("--sort", choices=("relevance", "date"), default="relevance")


    p_feed = sub.add_parser("feed", parents=[common], help="首页热榜")
    p_feed.add_argument("--limit", type=int, default=30)
    p_feed.add_argument("feed", nargs="?", choices=["top"], default="top")

    p_topic = sub.add_parser("topic", parents=[common], help="取讨论正文与评论")
    p_topic.add_argument("refs", nargs="+", help="条目 ID 或 item?id=... 链接，也可给外部链接让接口反查")
    p_topic.add_argument("--depth", type=int, default=2, help="展开层级，默认 2（一级评论加一层回复）")
    p_topic.add_argument("--max-posts", type=int, default=50, help="最多返回多少条评论，默认 50")
    p_topic.add_argument("--max-chars", type=int, default=2000, help="单条评论字符上限，默认 2000")

    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    proxy = resolve_proxy(args.proxy)
    client = urllib.request.build_opener(urllib.request.ProxyHandler(
        {"http": proxy, "https": proxy} if proxy else {}))
    try:
        if args.cmd == "topic":
            topics = []
            for ref in args.refs:
                node = _get(client, "/items/" + _item_id(client, ref))
                if node.get("type") != "story":
                    raise HnError("所给条目不是帖子")
                topics.append(_discussion(node, args))
            result = {"topics": topics}
        else:
            result = _listing(client, args)
        emit(result, args.output)
    except HnError as exc:
        sys.stderr.write(f"hackernews: {exc}\n")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
