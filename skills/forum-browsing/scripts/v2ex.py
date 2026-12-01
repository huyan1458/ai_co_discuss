# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""V2EX 客户端：公开 API v1 + sov2ex 第三方索引，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（sov2ex 关键词搜索）、topic（读帖及全部回复，可多个）、feed（hot、latest、node/<节点>）。
"""

import argparse
import json
import logging
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener

from common import emit, excerpt, html_digest, local_time, resolve_proxy


BASE_URL = "https://www.v2ex.com"
SEARCH_URL = "https://www.sov2ex.com/api/search"
PAGE_SIZE = 20
REQUEST_TIMEOUT = 30
RETRY_DELAY = 2
FEED_PATTERN = re.compile(r"hot|latest|node/[\w\-]+")
HEADERS = {"User-Agent": "forum-browsing/1.0", "Accept": "application/json"}
LOGGER = logging.getLogger("forum_browsing")


class ForumError(RuntimeError):
    """可汇报的请求或限流错误。"""


def build_client(proxy):
    """按代理配置创建 HTTP 客户端。"""
    return build_opener(ProxyHandler({"http": proxy, "https": proxy} if proxy else {}))


def get_json(client, url, attempts=2):
    """GET 一个 JSON 端点；网络错误重试一次（实测代理偶发断连），限流直接报告。"""
    for attempt in range(attempts):
        try:
            with client.open(Request(url, headers=HEADERS), timeout=REQUEST_TIMEOUT) as response:
                return json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            reset = error.headers.get("x-rate-limit-reset", "")
            hint = f"，额度重置时间 {local_time(int(reset))}" if reset.isdigit() else ""
            raise ForumError(f"HTTP {error.code}{hint}；403/429 通常是限流，等待后再试。") from None
        except (URLError, TimeoutError) as error:
            if attempt + 1 == attempts:
                raise ForumError(f"网络错误（{type(error).__name__}），请核对代理设置。") from None
            time.sleep(RETRY_DELAY)


def topic_url(topic_id):
    """帖子链接。"""
    return f"{BASE_URL}/t/{topic_id}"


def digest_text(item, field_html, field_text):
    """优先用渲染后的 HTML 提取文本、链接与图片数。"""
    if item.get(field_html):
        return html_digest(item[field_html])
    return item.get(field_text) or "", [], 0


def digest_summary(topic):
    """列表中的帖子摘要。"""
    return {
        "id": topic.get("id"), "title": topic.get("title"), "url": topic_url(topic.get("id")),
        "time": local_time(topic.get("created")), "author": (topic.get("member") or {}).get("username"),
        "category": (topic.get("node") or {}).get("name"), "posts_count": (topic.get("replies") or 0) + 1,
        "summary": excerpt(topic.get("content")),
    }


def read_topic(client, topic_id, raw):
    """读取帖子正文与全部回复（回复接口一次返回全部）。"""
    topics = get_json(client, f"{BASE_URL}/api/topics/show.json?id={topic_id}")
    if not topics:
        return {"id": topic_id, "error": "帖子不存在或不可见"}
    topic = topics[0]
    replies = get_json(client, f"{BASE_URL}/api/replies/show.json?topic_id={topic_id}")
    text, links, images = digest_text(topic, "content_rendered", "content")
    posts = [{"n": 1, "author": (topic.get("member") or {}).get("username"), "time": local_time(topic.get("created")),
              "reactions": None, "reply_to": None, "text": text, "links": links, "images": images}]
    for index, reply in enumerate(replies, start=2):
        text, links, images = digest_text(reply, "content_rendered", "content")
        posts.append({"n": index, "author": (reply.get("member") or {}).get("username"),
                      "time": local_time(reply.get("created")), "reactions": None, "reply_to": None,
                      "text": text, "links": links, "images": images})
    result = {
        "id": topic_id, "title": topic.get("title"), "url": topic_url(topic_id),
        "created": local_time(topic.get("created")), "tags": [(topic.get("node") or {}).get("name")],
        "posts_count": len(posts), "read_count": len(posts), "missing_post_ids": [], "complete": True,
        "related": [], "posts": posts,
    }
    if raw:
        result["raw"] = {"topic": topic, "replies": replies}
    return result


def search(client, args):
    """经 sov2ex 第三方索引搜索；收录可能滞后，结果标注来源。"""
    offset = (args.page - 1) * PAGE_SIZE
    data = get_json(client, SEARCH_URL + "?" + urlencode(
        {"q": args.query, "size": PAGE_SIZE, "from": offset, "sort": args.sort}))
    topics = []
    for hit in data.get("hits", []):
        source = hit.get("_source", {})
        highlight = " … ".join(sum((hit.get("highlight") or {}).values(), []))
        topics.append({
            "id": source.get("id"), "title": source.get("title"), "url": topic_url(source.get("id")),
            # sov2ex 的 created 不带时区，实测为 UTC
            "posts_count": (source.get("replies") or 0) + 1,
            "created": local_time(source["created"] + "+00:00") if source.get("created") else None,
            "last_posted": None, "tags": [], "hits": [{"n": None, "author": source.get("member"),
                                                         "reactions": None, "blurb": excerpt(highlight)}],
        })
    result = {"query": args.query, "page": args.page, "source": "sov2ex 第三方索引",
              "has_more": offset + PAGE_SIZE < (data.get("total") or 0), "topics": topics}
    if args.raw:
        result["raw"] = data
    return result


def read_feeds(client, feeds):
    """读取热门、最新或节点列表。"""
    results = {}
    for feed in feeds:
        if not FEED_PATTERN.fullmatch(feed):
            raise ForumError(f"不支持的列表：{feed}")
        if feed.startswith("node/"):
            url = f"{BASE_URL}/api/topics/show.json?node_name={feed.split('/', 1)[1]}"
        else:
            url = f"{BASE_URL}/api/topics/{feed}.json"
        results[feed] = [digest_summary(topic) for topic in get_json(client, url)]
    return {"feeds": results}


def parse_args():
    """解析命令行，命令与 linuxdo.py 保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认依次取 FORUM_PROXY、~/.forum-browsing/config.json、HTTPS_PROXY")
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="附带站点原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1)
    search_parser.add_argument("--sort", choices=["sumup", "created"], default="sumup", help="sumup 按相关度")
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("topic_ids", type=int, nargs="+")
    topic_parser.add_argument("--all", action="store_true", help="与 linuxdo.py 兼容；V2EX 始终读全部回复")
    commands.add_parser("feed").add_argument("feeds", nargs="*", default=["hot"],
                                             help="hot、latest、node/<节点>，可多个")
    return parser.parse_args()


def main():
    """运行 CLI。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    args = parse_args()
    client = build_client(resolve_proxy(args.proxy))
    try:
        if args.command == "search":
            result = search(client, args)
        elif args.command == "topic":
            result = {"topics": [read_topic(client, topic_id, args.raw) for topic_id in args.topic_ids]}
        else:
            result = read_feeds(client, args.feeds)
        emit(result, args.output)
        return 0
    except ForumError as error:
        LOGGER.error("%s", error)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
