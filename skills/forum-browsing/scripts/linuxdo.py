# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""Linux.do 客户端：独立持久登录会话 + 精简摘要输出。

命令：search（站内搜索）、topic（读帖，可多个）、feed（RSS 列表）、status、login。
默认输出精简摘要 JSON；--raw 附带站点原始响应。
"""

import argparse
import logging
from pathlib import Path
import re
import sys
from urllib.parse import quote, urlencode
import xml.etree.ElementTree as ElementTree

from browser_common import (ChallengeError, describe_error, NotFoundError, NotLoggedInError, RateLimitError, ReadResponse,
                            SessionError, Site)
from common import STATE_ROOT, emit, require_writable, excerpt, find_chrome, html_digest, local_time, resolve_proxy


# 放在用户主目录而非 AppData：MSIX 打包的宿主（如 Claude、Codex 桌面版）会把 AppData 写入
# 重定向到各自的包目录，导致每个宿主各有一份会话；主目录不受重定向影响，所有宿主共用同一份。
SITE = Site(
    name="Linux.do", state_dir=STATE_ROOT / "linux-do", base_url="https://linux.do",
    min_interval=10, rate_limit_pause=300, challenge_pause=300, home_settle_ms=5000,
    headful_key="linuxdo_headful",
    challenge_hint="Cloudflare 验证尚未恢复，暂不重试本站；先用公开搜索索引继续，人工恢复见 login。",
)
LOGIN_TIMEOUT = 600
POST_BATCH = 100
SEARCH_HITS_PER_TOPIC = 3
FEED_PATTERN = re.compile(r"latest|top/(daily|weekly|monthly)|tag/[\w\-]+")
TOPIC_ID_PATTERN = re.compile(r"/t/(?:[^/]+/)?(\d+)")
POSTS_PATTERN = re.compile(r"(\d+)\s*(?:posts?|个帖子)")
FEED_FOOTER = re.compile(r"\s*\d+\s*posts?\s*-\s*\d+\s*participants?\s*Read full topic\s*$")
DC_CREATOR = "{http://purl.org/dc/elements/1.1/}creator"
HEADERS = {"X-Requested-With": "XMLHttpRequest", "Accept": "application/json"}
LOGGER = logging.getLogger("forum_browsing")


def session_lock():
    """跨进程独占会话；被占用时排队等待。"""
    return SITE.session_lock()


def check_cooldown(manual=False):
    """读取持久冷却；手动恢复只放行验证冷却，不能绕过 429。"""
    return SITE.check_cooldown(manual)


def wait_for_request(manual=False):
    """跨调用、跨宿主限速；验证和限流冷却期内直接停止。"""
    SITE.wait_for_request(manual)


def record_rate_limit(response):
    """遵守 Retry-After，至少冷却五分钟。"""
    SITE.record_rate_limit(response.headers)


def browser_session(profile, proxy, visible=False):
    """创建持久独立会话；登录与匿名分别保存，不导入外部 Cookie。"""
    return SITE.browser_session(profile, proxy, visible)


def has_login_cookie(session):
    """仅判断本工具的浏览器是否有登录 Cookie，不输出值。"""
    return SITE.has_cookie(session, {"_t"})


def validate_response(response):
    """识别验证及限流，不把验证页误判为退出登录。"""
    if response.status == 429:
        record_rate_limit(response)
        raise RateLimitError("HTTP 429：已记录冷却时间，停止当前批次。")
    content_type = response.headers.get("content-type", "")
    title = re.search(r"<title[^>]*>(.*?)</title>", response.body, re.I | re.S) if "text/html" in content_type else None
    challenged = title and title.group(1).strip().lower().startswith(("just a moment", "attention required"))
    if response.headers.get("cf-mitigated") == "challenge" or challenged:
        SITE.record_challenge()
        raise ChallengeError("Cloudflare 验证页，登录状态未知；停止本站请求，先查公开索引。人工恢复用 login。")
    return response


def validate_home(page, response):
    """首页必须正常返回，不是验证页。"""
    if response is None:
        raise SessionError("首页未返回响应。")
    validate_response(ReadResponse(response.status, page.content(), response.all_headers()))
    if response.status != 200:
        raise SessionError(f"首页 HTTP {response.status}，未继续请求数据接口。")


def fetch_response(session, path, manual=False):
    """每会话只加载一次首页，再从同一网页发起同源只读请求，保留 Chrome 自动更新的会话。"""
    page = SITE.data_page(session, manual, validate_home)
    headers = HEADERS if not path.endswith(".rss") else {"Accept": "application/rss+xml, application/xml"}
    return validate_response(SITE.page_fetch(page, path, headers, manual))


def fetch_json(session, path, manual=False):
    """解析业务 JSON，区分认证错误、404 和其他失败，不重复请求。"""
    response = fetch_response(session, path, manual)
    try:
        data = response.json()
    except (ValueError, TypeError):
        raise SessionError(f"HTTP {response.status}，响应不是 JSON；未判定 Cookie 失效。") from None
    if not isinstance(data, dict):
        raise SessionError("响应不是预期的 JSON 对象。")
    if data.get("error_type") == "not_logged_in":
        raise NotLoggedInError("服务器返回 not_logged_in；请运行 login 重新登录，无需复制 Cookie。")
    if response.status == 404:
        raise NotFoundError("HTTP 404")
    if response.status != 200 or data.get("errors"):
        raise SessionError(f"HTTP {response.status}，类型 {data.get('error_type', 'unknown')}；请求未成功。")
    return data


def current_identity(session, manual=False):
    """向服务器核实登录身份，只返回用户名。"""
    if not has_login_cookie(session):
        return {"logged_in": False}
    data = fetch_json(session, "/session/current.json", manual)
    user = data.get("current_user", {})
    if not user.get("username"):
        raise NotLoggedInError("当前会话响应缺少用户名，登录未验证。")
    return {"logged_in": True, "username": user["username"]}


def login(session, anonymous=False):
    """打开可见窗口，等用户完成登录或真人验证，确认身份后关闭并保存。"""
    page = session.context.new_page()
    wait_for_request(manual=True)
    page.goto(SITE.base_url + ("/" if anonymous or has_login_cookie(session) else "/login"),
              wait_until="domcontentloaded", timeout=SITE.request_timeout)
    page.wait_for_timeout(SITE.home_settle_ms)
    LOGGER.info("请在弹出的 Chrome 窗口中完成登录或真人验证；确认后自动保存并关闭，最长等待 10 分钟。")

    def check(current):
        if not (anonymous or has_login_cookie(session)) or current.title().lower().startswith("just a moment"):
            return None
        try:
            if anonymous:
                response = fetch_json(session, "/latest.json", manual=True)
                if "topic_list" not in response:
                    raise SessionError("匿名读取尚未验证成功。")
                result = {"verified": True, "anonymous": True}
            else:
                result = current_identity(session, manual=True)
        except NotLoggedInError:
            return None
        SITE.clear_challenge()
        return result

    return SITE.wait_for_login(session, page, check, LOGIN_TIMEOUT)

def topic_url(topic_id):
    """帖子链接。"""
    return f"{SITE.base_url}/t/topic/{topic_id}"


def tag_names(tags):
    """兼容字符串或对象两种标签格式。"""
    return [tag if isinstance(tag, str) else tag.get("name") for tag in tags or []]


def digest_post(post):
    """单条正文或回复的精简表示。"""
    text, links, images = html_digest(post.get("cooked"))
    return {
        "n": post.get("post_number"), "author": post.get("username"),
        "time": local_time(post.get("created_at")),
        "reactions": post.get("reaction_users_count") or post.get("like_count") or 0,
        "reply_to": post.get("reply_to_post_number"), "text": text,
        "links": [link for link in links if "/uploads/" not in link], "images": images,
    }


def digest_topic(data, posts):
    """话题摘要：元信息、读取范围、相关帖与全部已读楼层。"""
    stream = data.get("post_stream", {}).get("stream", [])
    loaded = {post.get("id") for post in posts}
    related = (data.get("related_topics") or []) + (data.get("suggested_topics") or [])
    return {
        "id": data.get("id"), "title": data.get("title"), "url": topic_url(data.get("id")),
        "created": local_time(data.get("created_at")), "tags": tag_names(data.get("tags")),
        "posts_count": data.get("posts_count"), "read_count": len(posts),
        "missing_post_ids": [post_id for post_id in stream if post_id not in loaded],
        "related": [{"id": item.get("id"), "title": item.get("title"), "url": topic_url(item.get("id")),
                     "posts_count": item.get("posts_count")} for item in related],
        "posts": [digest_post(post) for post in sorted(posts, key=lambda post: post.get("post_number", 0))],
    }


def read_topic(session, topic_id, read_all, raw):
    """读取话题；read_all 时在同一会话内分批补齐未加载的楼层。"""
    data = fetch_json(session, f"/t/topic/{topic_id}.json")
    posts = list(data.get("post_stream", {}).get("posts", []))
    loaded = {post.get("id") for post in posts}
    missing = [post_id for post_id in data.get("post_stream", {}).get("stream", []) if post_id not in loaded]
    raw_parts = [data]
    for start in range(0, len(missing) if read_all else 0, POST_BATCH):
        query = urlencode({"post_ids[]": missing[start:start + POST_BATCH]}, doseq=True)
        extra = fetch_json(session, f"/t/{topic_id}/posts.json?{query}")
        raw_parts.append(extra)
        posts.extend(post for post in extra.get("post_stream", {}).get("posts", []) if post.get("id") not in loaded)
        loaded.update(post.get("id") for post in posts)
    result = digest_topic(data, posts)
    result["complete"] = not result["missing_post_ids"]
    if raw:
        result["raw"] = raw_parts
    return result


def read_topics(args, proxy):
    """先匿名读取；匿名 404 的帖子自动改用登录会话重试一次。"""
    results, retry = {}, list(args.topic_ids) if args.authenticated else []
    if not args.authenticated:
        with browser_session(SITE.state_dir / "anonymous-profile", proxy) as session:
            for topic_id in args.topic_ids:
                try:
                    results[topic_id] = read_topic(session, topic_id, args.all, args.raw)
                except NotFoundError:
                    retry.append(topic_id)
    if retry:
        with browser_session(SITE.state_dir / "chrome-profile", proxy) as session:
            logged_in = has_login_cookie(session)
            for topic_id in retry:
                if not logged_in:
                    results[topic_id] = {"id": topic_id, "error": "匿名读取 404，独立会话未登录，无法用登录重试"}
                    continue
                try:
                    results[topic_id] = read_topic(session, topic_id, args.all, args.raw) | {"via": "login"}
                except NotFoundError:
                    results[topic_id] = {"id": topic_id, "error": "登录后仍 404：可能已删除、无权限或不存在"}
    return {"topics": [results[topic_id] for topic_id in args.topic_ids]}


def search(session, args):
    """站内搜索，按搜索排名列出话题及其命中片段。"""
    if not has_login_cookie(session):
        raise NotLoggedInError("独立会话尚未登录，请先运行 login。不会读取日常浏览器或旧文档里的 Cookie。")
    data = fetch_json(session, "/search.json?" + urlencode({"q": args.query, "page": args.page}))
    topics = {topic["id"]: topic for topic in data.get("topics", [])}
    hits, order = {}, []
    for post in data.get("posts", []):
        topic_id = post.get("topic_id")
        if topic_id not in topics:
            continue
        if topic_id not in hits:
            hits[topic_id], order = [], order + [topic_id]
        hits[topic_id].append({"n": post.get("post_number"), "author": post.get("username"),
                               "reactions": post.get("like_count", 0), "blurb": post.get("blurb")})
    order += [topic_id for topic_id in topics if topic_id not in hits]
    result = {
        "source": "site_search", "query": args.query, "page": args.page,
        "has_more": bool(data.get("grouped_search_result", {}).get("more_full_page_results")),
        "topics": [{"id": topic_id, "title": topics[topic_id].get("title"), "url": topic_url(topic_id),
                    "posts_count": topics[topic_id].get("posts_count"),
                    "created": local_time(topics[topic_id].get("created_at")),
                    "last_posted": local_time(topics[topic_id].get("last_posted_at")),
                    "tags": tag_names(topics[topic_id].get("tags")),
                    "hits": hits.get(topic_id, [])[:SEARCH_HITS_PER_TOPIC]} for topic_id in order],
    }
    if args.raw:
        result["raw"] = data
    return result


def digest_feed_item(item):
    """RSS 条目的精简表示。"""
    link = item.findtext("link") or ""
    text, _, _ = html_digest(item.findtext("description"))
    topic_match, posts_match = TOPIC_ID_PATTERN.search(link), POSTS_PATTERN.search(text)
    return {
        "id": int(topic_match.group(1)) if topic_match else None, "title": item.findtext("title"),
        "url": link, "time": local_time(item.findtext("pubDate")), "author": item.findtext(DC_CREATOR),
        "category": item.findtext("category"),
        "posts_count": int(posts_match.group(1)) if posts_match else None,
        "summary": excerpt(FEED_FOOTER.sub("", text)),
    }


def read_feeds(feeds, proxy):
    """在持久匿名会话的同一网页中依次读取多个 RSS 源。"""
    results = {}
    with browser_session(SITE.state_dir / "anonymous-profile", proxy) as session:
        for feed in feeds:
            if not FEED_PATTERN.fullmatch(feed):
                raise SessionError(f"不支持的 RSS 源：{feed}")
            response = fetch_response(session, "/" + quote(feed) + ".rss")
            if response.status != 200:
                raise SessionError(f"RSS {feed} HTTP {response.status}，请求未成功。")
            try:
                root = ElementTree.fromstring(response.body)
            except ElementTree.ParseError:
                raise SessionError(f"RSS {feed} 不是可解析的 XML。") from None
            results[feed] = [digest_feed_item(item) for item in root.findall("./channel/item")]
    return {"source": "rss", "feeds": results}


def execute(args, proxy):
    """按命令选择匿名或独立登录会话并执行。"""
    check_cooldown(manual=args.command == "login")
    if args.command == "feed":
        return read_feeds(args.feeds, proxy)
    if args.command == "topic":
        return read_topics(args, proxy)
    anonymous = args.command == "login" and args.anonymous
    profile = SITE.state_dir / ("anonymous-profile" if anonymous else "chrome-profile")
    with browser_session(profile, proxy, visible=args.command == "login") as session:
        if args.command == "login":
            return login(session, anonymous)
        if args.command == "status":
            return current_identity(session)
        return search(session, args)


def parse_args():
    """解析有限的只读命令，不接受任意 URL 或 Cookie。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认依次取 FORUM_PROXY、~/.forum-browsing/config.json、HTTPS_PROXY")
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="附带站点原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login").add_argument("--anonymous", action="store_true", help="仅恢复匿名读帖会话的验证")
    commands.add_parser("status")
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1)
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("topic_ids", type=int, nargs="+")
    topic_parser.add_argument("--all", action="store_true", help="补齐全部楼层")
    topic_parser.add_argument("--authenticated", action="store_true", help="跳过匿名读取，直接用登录会话")
    commands.add_parser("feed").add_argument(
        "feeds", nargs="*", default=["latest"], help="latest、top/daily|weekly|monthly、tag/<标签>，可多个")
    return parser.parse_args()


def failure_result(args, error):
    """输出可判读的失败与后续入口，不伪装成零命中或自动调用第三方。"""
    kind = "session_error"
    if isinstance(error, ChallengeError):
        kind = "challenge"
    elif isinstance(error, NotLoggedInError):
        kind = "not_logged_in"
    elif isinstance(error, RateLimitError):
        kind = "rate_limited"
    result = {"ok": False, "error_type": kind, "message": str(error)}
    if kind in {"challenge", "not_logged_in", "rate_limited"}:
        query = re.sub(r"\b(?:order|in|tags|category):\S+", "", getattr(args, "query", ""))
        result["fallback"] = {
            "kind": "web_search", "query": "site:linux.do/t/ " + " ".join(query.split()),
            "coverage": "公开索引可能延迟或缺漏；命中片段不是已读正文或全部回复。",
        }
    return result


def main():
    """运行 CLI；凭据只保存在独立 Chrome profile，错误不输出原始请求。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    logging.getLogger("scrapling").setLevel(logging.ERROR)
    args = parse_args()
    if not require_writable(SITE.state_dir, args.output):
        return 2
    try:
        if not find_chrome():
            raise SessionError("未找到 Google Chrome：Linux.do 需要本机安装 Chrome（https://www.google.com/chrome/）。")
        with session_lock():
            result = execute(args, resolve_proxy(args.proxy))
        emit(result, args.output)
        return 0
    except SessionError as error:
        emit(failure_result(args, error), args.output)
        LOGGER.error("%s", error)
        return 2
    except Exception as error:
        LOGGER.error("执行失败（%s）；未输出可能含凭据的异常详情。运行 scripts/check.py 检查环境与网络。",
                     describe_error(error))
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
