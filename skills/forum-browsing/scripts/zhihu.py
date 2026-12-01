# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""知乎客户端：独立持久登录会话；搜索走页面内同源请求，读帖走真实网页，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（综合搜索）、topic（读问题及回答、单个回答或专栏文章，可多个）、status、login。
知乎匿名几乎不可用（实测问题页跳登录页，接口返回 40362 或 ZERR_NOT_LOGIN），所以全部命令需要登录。
搜索接口登录后同源请求可用；回答、专栏接口要页面 JS 计算的 x-zse-96 签名，自发请求返回 10003，
所以 topic 打开问题、回答、专栏网页，读页面内嵌的 js-initialData，需要更多回答时滚动并截获网页自己的请求。
接口地址与字段参考 OpenCLI clis/zhihu/search.js、question.js、auth.js（Apache-2.0）。
知乎是国内站，默认不走代理（实测经代理访问更容易触发 40362）。
"""

import argparse
import json
import logging
import re
import sys
from urllib.parse import urlencode, urlparse

from browser_common import (BadInputError, Capture, describe_error, ChallengeError, NotFoundError, NotLoggedInError, RateLimitError,
                            SessionError, Site)
from common import STATE_ROOT, emit, excerpt, find_chrome, html_digest, local_time, require_writable


SITE = Site(
    name="知乎", state_dir=STATE_ROOT / "zhihu", base_url="https://www.zhihu.com", direct=True,
    min_interval=10, rate_limit_pause=900, challenge_pause=1800, home_settle_ms=3000,
    challenge_hint="需要立即恢复时由用户运行 login 在窗口里处理。",
)
BASE_URL = SITE.base_url
PROFILE_DIR = SITE.state_dir / "chrome-profile"
LOGIN_TIMEOUT = 600
PAGE_SIZE = 20
DEFAULT_ANSWERS = 5
ALL_ANSWERS = 50
MAX_TARGETS = 3
SEARCH_HITS = ("answer", "article", "question")
ANOMALY_CODES = {40362, 10003}
QUESTION_URL = re.compile(r"/question/(\d+)(?:/answer/(\d+))?")
ARTICLE_URL = re.compile(r"/p/(\d+)")
EM_TAG = re.compile(r"</?em>")
SCROLL_DISTANCE = 6000
SCROLL_POINT = (720, 450)
MAX_MISSES = 3
SCROLL_PAUSE_MS = 2500
SECURITY_TEXT = re.compile(r"安全验证|异常访问")
INITIAL_DATA_JS = "() => { const node = document.getElementById('js-initialData'); return node ? node.textContent : ''; }"
LOGGER = logging.getLogger("forum_browsing")


def has_login_cookie(session):
    """只看本工具浏览器里是否有 z_c0 登录 Cookie，不输出值。"""
    return SITE.has_cookie(session, {"z_c0"})


def validate_home(page, response):
    """首页跳到登录页说明会话未登录或已失效。"""
    if "/signin" in page.url:
        raise NotLoggedInError("知乎首页跳到了登录页，会话未登录或已失效；请用户运行 login。")


def fetch_json(session, path, manual=False):
    """从知乎首页发起同源只读请求，按状态码和错误码分类，不重试。"""
    page = SITE.data_page(session, manual, validate_home)
    response = SITE.page_fetch(page, path, manual=manual)
    try:
        data = response.json()
    except ValueError:
        raise SessionError(f"HTTP {response.status}，响应不是 JSON。") from None
    error = data.get("error") if isinstance(data, dict) else None
    if response.status == 200 and not error:
        return data
    code = (error or {}).get("code")
    if response.status == 429:
        SITE.record_rate_limit(response.headers)
        raise RateLimitError("HTTP 429：已冷却至少 15 分钟，停止本轮请求。")
    if code in ANOMALY_CODES:
        SITE.record_challenge()
        raise ChallengeError(f"知乎判定请求异常（{code}），已冷却 30 分钟；不换 IP、不连续重试。")
    if response.status == 401 or code == 101:
        raise NotLoggedInError("知乎返回未登录；请用户运行 login，不需要复制 Cookie。")
    if response.status in (403, 404, 410):
        raise NotFoundError(f"HTTP {response.status}：内容不存在、已删除或无权查看。")
    raise SessionError(f"HTTP {response.status}，错误码 {code}；请求未成功。")


def current_identity(session, manual=False):
    """向服务器核实登录身份，只返回昵称和个性域名。"""
    if not has_login_cookie(session):
        return {"logged_in": False}
    data = fetch_json(session, "/api/v4/me?include=url_token", manual)
    if not data.get("url_token"):
        raise NotLoggedInError("身份接口没有返回用户，登录未验证。")
    return {"logged_in": True, "username": data.get("name"), "url_token": data.get("url_token")}


def login(session):
    """弹出可见窗口，等用户自己登录；向服务器核实身份后保存并关闭。"""
    page = session.context.pages[0] if session.context.pages else session.context.new_page()
    SITE.wait_for_request(manual=True)
    page.goto(BASE_URL + "/signin", wait_until="domcontentloaded", timeout=SITE.request_timeout)
    LOGGER.info("请在弹出的 Chrome 窗口里登录知乎（扫码或验证码）；检测到登录后自动核实并关闭，最长等待 10 分钟。")

    def check(current):
        if not has_login_cookie(session) or "/signin" in current.url:
            return None
        try:
            result = current_identity(session, manual=True)
        except NotLoggedInError:
            return None
        SITE.clear_challenge()
        return result

    return SITE.wait_for_login(session, page, check, LOGIN_TIMEOUT)

def plain(html):
    """去掉搜索高亮标签后转纯文本。"""
    return html_digest(EM_TAG.sub("", html or ""))[0]


def item_url(obj):
    """搜索结果对应的网页链接（OpenCLI search.js 的 itemUrl）。"""
    if obj.get("type") == "answer":
        return f"{BASE_URL}/question/{(obj.get('question') or {}).get('id')}/answer/{obj.get('id')}"
    if obj.get("type") == "article":
        return f"https://zhuanlan.zhihu.com/p/{obj.get('id')}"
    return f"{BASE_URL}/question/{obj.get('id')}"


def search(session, query, page_number):
    """综合搜索，每页 20 条，只保留回答、文章、问题。"""
    if not has_login_cookie(session):
        raise NotLoggedInError("知乎搜索需要登录；请用户运行 login。")
    params = {"q": query, "t": "general", "offset": (page_number - 1) * PAGE_SIZE, "limit": PAGE_SIZE}
    data = fetch_json(session, "/api/v4/search_v3?" + urlencode(params))
    topics = []
    for item in data.get("data") or []:
        obj = item.get("object") or {}
        if item.get("type") != "search_result" or obj.get("type") not in SEARCH_HITS:
            continue
        question = obj.get("question") or {}
        topics.append({
            "id": obj.get("id"), "type": obj.get("type"), "url": item_url(obj),
            "title": plain(obj.get("title") or question.get("name")),
            "author": (obj.get("author") or {}).get("name"),
            "created": local_time(obj.get("created_time")), "reactions": obj.get("voteup_count"),
            "posts_count": obj.get("comment_count") if obj.get("type") != "question" else obj.get("answer_count"),
            "summary": excerpt(plain(obj.get("excerpt") or obj.get("description"))),
        })
    return {"query": query, "page": page_number, "source": "知乎站内搜索",
            "has_more": not (data.get("paging") or {}).get("is_end", True), "topics": topics}


def field(item, snake):
    """同时兼容接口的下划线字段和 js-initialData 的驼峰字段。"""
    camel = re.sub(r"_(\w)", lambda match: match.group(1).upper(), snake)
    value = item.get(snake)
    return item.get(camel) if value is None else value


def digest_answer(answer, number):
    """一条回答的精简表示；赞同数记为 reactions。"""
    text, links, images = html_digest(answer.get("content"))
    return {"n": number, "id": str(answer.get("id")), "author": (answer.get("author") or {}).get("name"),
            "time": local_time(field(answer, "created_time")), "reactions": field(answer, "voteup_count") or 0,
            "comments": field(answer, "comment_count") or 0, "reply_to": None, "text": text,
            "links": links, "images": images}


def check_page(page):
    """跳登录页或安全验证页时停止；验证页记冷却。"""
    if "/signin" in page.url:
        raise NotLoggedInError("知乎页面跳到了登录页，会话未登录或已失效；请用户运行 login。")
    if "unhuman" in page.url or SECURITY_TEXT.search(page.title() or ""):
        SITE.record_challenge()
        raise ChallengeError("知乎弹出安全验证，已冷却 30 分钟；不自动处理验证，不连续重试。")


def open_page(session, url, capture_paths=()):
    """限速后打开知乎网页，读页面内嵌的 js-initialData；返回 (page, capture, initialState)。

    回答、专栏接口要页面 JS 计算的 x-zse-96 签名，脚本自己发请求会被拒（10003），
    所以只读网页已经拿到的数据，或截获网页自己发出的请求。
    """
    SITE.wait_for_request()
    page = session.context.pages[0] if session.context.pages else session.context.new_page()
    capture = Capture(page, capture_paths)
    try:
        response = page.goto(url, wait_until="domcontentloaded", timeout=SITE.request_timeout)
        page.wait_for_timeout(SITE.home_settle_ms)
        check_page(page)
        if response is not None and response.status == 404:
            raise NotFoundError("HTTP 404：内容不存在或已删除。")
        raw = page.evaluate(INITIAL_DATA_JS)
        state = (json.loads(raw) if raw else {}).get("initialState") or {}
        if not state.get("entities"):
            raise SessionError("页面里没有 js-initialData，可能被拦截或页面改版；未继续请求。")
    except BaseException:
        capture.close()
        raise
    return page, capture, state


def feed_answers(capture, paths):
    """从截获的回答列表响应里取回答；网页自己的请求被拒时按错误码停止。"""
    answers, ended = [], False
    for path in paths:
        for response in capture.responses[path]:
            try:
                body = response.json()
            except ValueError:
                continue
            if not isinstance(body, dict):
                continue
            code = (body.get("error") or {}).get("code")
            if code in ANOMALY_CODES:
                SITE.record_challenge()
                raise ChallengeError(f"知乎拒绝了网页自己的回答请求（{code}），已冷却 30 分钟。")
            for item in body.get("data") or []:
                target = item.get("target") if isinstance(item.get("target"), dict) else item
                if target.get("type") == "answer":
                    answers.append(target)
            ended = ended or bool((body.get("paging") or {}).get("is_end"))
    return answers, ended


def load_more_answers(page, capture, paths, answers, limit):
    """滚动问题页，让网页自己加载后续回答；读够 limit、到底或连续三轮没有新回答时停止。"""
    misses = 0
    page.mouse.move(*SCROLL_POINT)
    while len(answers) < limit and misses < MAX_MISSES:
        before = len(answers)
        page.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
        page.mouse.wheel(0, SCROLL_DISTANCE)
        page.wait_for_timeout(SCROLL_PAUSE_MS)
        loaded, ended = feed_answers(capture, paths)
        known = {str(item.get("id")) for item in answers}
        answers += [item for item in loaded if str(item.get("id")) not in known]
        misses = misses + 1 if len(answers) == before else 0
        if ended:
            break
    return answers


def initial_answers(state, question_id):
    """问题页首屏内嵌的回答，按页面顺序。"""
    entities = state["entities"].get("answers") or {}
    listed = ((state.get("question") or {}).get("answers") or {}).get(question_id) or {}
    order = [str(item.get("target") if isinstance(item, dict) else item) for item in listed.get("ids") or []]
    order += [key for key in entities if key not in order]
    answers = [entities[key] for key in order if key in entities]
    return [item for item in answers if str((item.get("question") or {}).get("id", question_id)) == question_id]


def read_question(session, question_id, answer_id, read_all):
    """问题描述 + 默认排序的前若干回答；给了回答 ID 时只读这一条。"""
    paths = (f"/api/v4/questions/{question_id}/feeds", f"/api/v4/questions/{question_id}/answers")
    url = f"{BASE_URL}/question/{question_id}" + (f"/answer/{answer_id}" if answer_id else "")
    page, capture, state = open_page(session, url, () if answer_id else paths)
    try:
        question = (state["entities"].get("questions") or {}).get(question_id) or {}
        if answer_id:
            answer = (state["entities"].get("answers") or {}).get(answer_id)
            if not answer:
                raise NotFoundError(f"回答 {answer_id} 不在页面数据里：可能已删除或被折叠。")
            answers = [answer]
        else:
            limit = ALL_ANSWERS if read_all else DEFAULT_ANSWERS
            answers = load_more_answers(page, capture, paths, initial_answers(state, question_id), limit)[:limit]
    finally:
        capture.close()
    text, links, images = html_digest(question.get("detail"))
    first = {"n": 1, "author": (question.get("author") or {}).get("name"), "time": local_time(question.get("created")),
             "reactions": None, "reply_to": None, "text": text, "links": links, "images": images}
    posts = [first] + [digest_answer(answer, index) for index, answer in enumerate(answers, start=2)]
    total = field(question, "answer_count") or 0
    return {"id": question_id, "type": "question", "title": question.get("title"), "url": url,
            "created": local_time(question.get("created")), "tags": [], "posts_count": total + 1,
            "read_count": len(posts), "missing_post_ids": [],
            "complete": not answer_id and len(answers) >= total, "related": [], "posts": posts}


def read_article(session, article_id):
    """专栏文章正文；评论不读，所以 complete 为假。"""
    _, capture, state = open_page(session, f"https://zhuanlan.zhihu.com/p/{article_id}")
    capture.close()
    article = (state["entities"].get("articles") or {}).get(article_id)
    if not article:
        raise NotFoundError(f"专栏文章 {article_id} 不在页面数据里：可能已删除。")
    text, links, images = html_digest(article.get("content"))
    post = {"n": 1, "author": (article.get("author") or {}).get("name"), "time": local_time(article.get("created")),
            "reactions": field(article, "voteup_count"), "reply_to": None, "text": text, "links": links,
            "images": images}
    return {"id": article_id, "type": "article", "title": article.get("title"),
            "url": f"https://zhuanlan.zhihu.com/p/{article_id}", "created": local_time(article.get("created")),
            "tags": [], "posts_count": (field(article, "comment_count") or 0) + 1, "read_count": 1,
            "missing_post_ids": [], "complete": False, "related": [], "posts": [post]}


def read_topic(session, target, read_all):
    """按链接类型分派：问题 ID/链接、回答链接、专栏文章链接。"""
    text = target.strip()
    if text.isdigit():
        return read_question(session, text, None, read_all)
    parsed = urlparse(text if "://" in text else "https://" + text)
    host = parsed.hostname or ""
    question, article = QUESTION_URL.search(parsed.path), ARTICLE_URL.search(parsed.path)
    if host.endswith("zhihu.com") and question:
        return read_question(session, question.group(1), question.group(2), read_all)
    if host == "zhuanlan.zhihu.com" and article:
        return read_article(session, article.group(1))
    raise BadInputError(f"认不出知乎问题、回答或专栏链接：{target}")


def execute(args, proxy):
    """按命令打开会话并执行。"""
    SITE.check_cooldown(manual=args.command == "login")
    with SITE.browser_session(PROFILE_DIR, proxy, visible=args.command == "login") as session:
        if args.command == "login":
            return login(session)
        if args.command == "status":
            return current_identity(session)
        if not has_login_cookie(session):
            raise NotLoggedInError("知乎匿名不可用，独立会话尚未登录；请用户运行 login。")
        if args.command == "search":
            return search(session, args.query, args.page)
        results = []
        for target in args.targets:
            try:
                results.append(read_topic(session, target, args.all))
            except SessionError as error:
                if error.kind in ("challenge", "rate_limited", "not_logged_in"):
                    raise
                results.append({"id": target, "error": error.kind, "message": str(error)})
        return {"topics": results}


def parse_args():
    """解析有限的只读命令，不接受任意 URL 或 Cookie。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认不走代理；确需代理时显式传入")
    parser.add_argument("--output", help="结果写入文件；默认打印到标准输出")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login")
    commands.add_parser("status")
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1, choices=range(1, 6), metavar="1-5")
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("targets", nargs="+", help="问题 ID、问题/回答链接或专栏文章链接")
    topic_parser.add_argument("--all", action="store_true", help=f"滚动加载更多回答，上限 {ALL_ANSWERS}（默认 {DEFAULT_ANSWERS}；实测网页目前只预取到约 10 个）")
    args = parser.parse_args()
    if args.command == "topic" and len(args.targets) > MAX_TARGETS:
        parser.error(f"一次最多 {MAX_TARGETS} 个目标")
    return args


def main():
    """运行 CLI；凭据只在独立 Chrome 配置里，错误不输出原始请求。"""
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
            raise SessionError("未找到 Google Chrome：知乎脚本需要本机安装 Chrome。")
        with SITE.session_lock():
            result = execute(args, args.proxy)
        emit(result, args.output)
        return 0
    except SessionError as error:
        emit({"ok": False, "error_type": error.kind, "message": str(error)}, args.output)
        LOGGER.error("%s", error)
        return 2
    except Exception as error:
        LOGGER.error("执行失败（%s）；未输出可能含凭据的异常详情。", describe_error(error))
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
