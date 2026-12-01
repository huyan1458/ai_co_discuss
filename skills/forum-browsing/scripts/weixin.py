# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""微信公众号客户端：搜狗微信新版搜索 + 公众号文章直连读取，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（搜狗微信关键词搜索）、topic（读公众号文章正文，可多个）、status（检查状态）、login（用户完成登录或验证）。
文章读取优先直连 HTTP（不走代理），遇环境验证时回退真实 Chrome 等待放行；搜索沿用 linuxdo.py 的真实 Chrome 会话路线。
URL 规范化、环境异常识别及正文/代码块提取逻辑参考 OpenCLI（https://github.com/jackwener/OpenCLI，Apache-2.0）
`clis/weixin/download.js` 与 `clis/weixin/search.js` 的实现并按新版 `www.sogou.com/iweixin` 适配。
"""

import argparse
from html import unescape
from html.parser import HTMLParser
import json
import logging
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener

from browser_common import ChallengeError, describe_error, NotFoundError, NotLoggedInError, RateLimitError, SessionError, Site
from common import STATE_ROOT, emit, excerpt, find_chrome, html_digest, local_time, require_writable


SOGOU_BASE_URL = "https://www.sogou.com"
SOGOU_SEARCH_PATH = "/iweixin"
WECHAT_HOST = "mp.weixin.qq.com"
SITE = Site(
    name="搜狗微信", state_dir=STATE_ROOT / "weixin", base_url=SOGOU_BASE_URL, direct=True,
    min_interval=10, rate_limit_pause=300, challenge_pause=300, home_settle_ms=3000,
    challenge_hint="可先用公开索引继续，人工恢复见 login。",
)
STATE_DIR = SITE.state_dir
HOME_SETTLE_MS = SITE.home_settle_ms
REQUEST_TIMEOUT = SITE.request_timeout
HTTP_TIMEOUT = 20
LOGIN_TIMEOUT = 600
LOCK_WAIT = 180
MAX_TARGETS = 5
VERIFY_WAIT_S = 15
VERIFY_POLL_S = 1.0
HTTP_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9",
}
WRAP_QUOTE_PAIRS = (
    ('"', '"'), ("'", "'"), ("“", "”"), ("‘", "’"),
    ("「", "」"), ("『", "』"), ("„", "‟"), ("‹", "›"), ("«", "»"),
)
LEADING_WRAP = {pair[0] for pair in WRAP_QUOTE_PAIRS} | {"<"}
TRAILING_WRAP = {pair[1] for pair in WRAP_QUOTE_PAIRS} | {">"}
BLOCK_TAGS = {"p", "br", "div", "section", "li", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "tr"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
HIGHLIGHT_CHARS = re.compile(r"[\ue40a\ue40b]")
NEXT_PUSH_RE = re.compile(r'self\.__next_f\.push\(\[1,"(.*?)"\]\)</script>', re.S)
CREATE_TIME_JS_RE = re.compile(r"create_time\s*:\s*JsDecode\('([^']+)'\)(?=[\s,;}]|$)")
CREATE_TIME_DIRECT_RE = re.compile(r"""create_time\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|(\d+))(?=[\s,;}]|$)""")
VAR_CT_RE = re.compile(r"""var\s+ct\s*=\s*["'](\d{10,13})["']""")
VAR_NICKNAME_RE = re.compile(r"""var\s+nickname\s*=\s*htmlDecode\("([^"]*)"\)""")
META_OG_TITLE_RE = re.compile(r'<meta\s+property=["\']og:title["\']\s+content=["\']([^"\']*)["\']', re.I)
SOGOU_LOGIN_PROMPT = "请登录后继续查看内容"
SOGOU_CAPTCHA_HINT = "此验证码用于确认"
SOGOU_EMPTY_HINT = "抱歉，没有找到相关网页"
LOGGER = logging.getLogger("forum_browsing")


HTML_ACCEPT = {"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"}


def session_lock():
    """跨进程独占浏览器及搜狗检索会话。"""
    return SITE.session_lock()


def check_cooldown(manual=False):
    """检查限流及验证冷却期；手动恢复只放行验证冷却，不跳过 429。"""
    return SITE.check_cooldown(manual)


def record_challenge():
    """记录验证拦截冷却时间。"""
    SITE.record_challenge()


def browser_session(profile, proxy="", visible=False):
    """创建独立 Chrome 会话；国内站点默认禁用系统代理。"""
    return SITE.browser_session(profile, proxy, visible)


def strip_boundary_wraps(value):
    """剥离粘贴链接首尾常见的中英文引号与尖括号（参考 OpenCLI clis/weixin/download.js）。"""
    text = value
    for _ in range(4):
        before = text
        for open_q, close_q in WRAP_QUOTE_PAIRS:
            if len(text) >= 2 and text.startswith(open_q) and text.endswith(close_q):
                text = text[len(open_q):-len(close_q)].strip()
                break
        while text and text[0] in LEADING_WRAP:
            text = text[1:].lstrip()
        while text and text[-1] in TRAILING_WRAP:
            text = text[:-1].rstrip()
        if text == before:
            break
    return text


def normalize_wechat_url(raw):
    """规范化公众号文章链接（参考 OpenCLI clis/weixin/download.js）。"""
    text = strip_boundary_wraps((raw or "").strip())
    if not text:
        raise SessionError("文章链接不能为空。")
    text = re.sub(r"\\+([:/&?=#%])", r"\1", text)
    text = unescape(text)
    if text.startswith((f"{WECHAT_HOST}/", f"//{WECHAT_HOST}/")):
        text = "https://" + text.lstrip("/")
    parsed = urlsplit(text)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.hostname.lower() != WECHAT_HOST:
        raise SessionError(f"不是合法的公众号文章链接：{raw}")
    return urlunsplit(("https", parsed.netloc, parsed.path, parsed.query, parsed.fragment))


def detect_wechat_access_issue(plain_text, html_str):
    """识别公众号环境异常验证与已删除/违规页面（参考 OpenCLI clis/weixin/download.js）。"""
    compact = " ".join((plain_text or "").split())
    if "环境异常" in compact and ("完成验证后即可继续访问" in compact or "去验证" in compact):
        return "verification"
    if "secitptpage/verify.html" in html_str or re.search(r'id=["\']js_verify["\']', html_str):
        return "verification"
    if any(hint in compact for hint in ("该内容已被发布者删除", "此内容因违规无法查看", "此内容发送失败无法查看", "该内容暂无法查看")):
        return "not_found"
    return ""


class _WeChatArticleParser(HTMLParser):
    """从微信公众号 HTML 中提取标题、公众号名、发布时间及 #js_content 正文。"""

    def __init__(self):
        super().__init__()
        self.title_parts, self.author_parts, self.time_parts = [], [], []
        self.content_parts, self.links, self.images = [], [], 0
        self.title_depth = self.author_depth = self.time_depth = 0
        self.content_depth = self.skip_depth = self.code_depth = 0
        self.code_lang, self.code_lines, self.code_line_buf = "", [], []
        self.in_line_index_depth = 0

    def _has_class(self, attrs, name):
        return name in (attrs.get("class") or "").split()

    def handle_starttag(self, tag, attrs):
        attr_map = dict(attrs)
        elem_id = attr_map.get("id") or ""
        is_void = tag in VOID_TAGS
        if self.title_depth:
            if not is_void:
                self.title_depth += 1
        elif elem_id in ("activity-name", "js_text_title") or self._has_class(attr_map, "rich_media_title"):
            if not self.title_parts:
                self.title_depth = 1
        if self.author_depth:
            if not is_void:
                self.author_depth += 1
        elif elem_id == "js_name" or self._has_class(attr_map, "wx_follow_nickname"):
            if not self.author_parts:
                self.author_depth = 1
        if self.time_depth:
            if not is_void:
                self.time_depth += 1
        elif elem_id == "publish_time" and not self.time_parts:
            self.time_depth = 1
        if self.content_depth:
            if not is_void:
                self.content_depth += 1
            self._handle_content_start(tag, attr_map, is_void)
        elif elem_id == "js_content":
            self.content_depth = 1

    def _handle_content_start(self, tag, attr_map, is_void):
        """处理 #js_content 内部标签：代码块、噪声屏蔽、外链与图片计数。"""
        if self.skip_depth:
            if not is_void:
                self.skip_depth += 1
            return
        if tag in ("script", "style") or self._has_class(attr_map, "qr_code_pc") or self._has_class(attr_map, "reward_area"):
            if not is_void:
                self.skip_depth = 1
            return
        if self._has_class(attr_map, "code-snippet__fix") and not self.code_depth:
            self.code_depth, self.code_lang, self.code_lines = 1, "", []
            return
        if self.code_depth:
            if not is_void:
                self.code_depth += 1
            if self._has_class(attr_map, "code-snippet__line-index"):
                self.in_line_index_depth = 1
            elif self.in_line_index_depth and not is_void:
                self.in_line_index_depth += 1
            elif tag == "pre" and attr_map.get("data-lang"):
                self.code_lang = attr_map["data-lang"]
            elif tag == "code":
                self.code_line_buf = []
            return
        if tag in BLOCK_TAGS:
            self.content_parts.append("\n")
        if tag == "a" and (attr_map.get("href") or "").startswith("http"):
            self.links.append(attr_map["href"])
        if tag == "img" and (attr_map.get("data-src") or attr_map.get("src")):
            self.images += 1

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        if self.title_depth:
            self.title_depth -= 1
        if self.author_depth:
            self.author_depth -= 1
        if self.time_depth:
            self.time_depth -= 1
        if self.content_depth:
            self._handle_content_end(tag)
            self.content_depth -= 1

    def _handle_content_end(self, tag):
        """闭合 #js_content 内部标签与代码块缓冲。"""
        if self.skip_depth:
            self.skip_depth -= 1
            return
        if self.code_depth:
            if self.in_line_index_depth:
                self.in_line_index_depth -= 1
            elif tag == "code":
                line = "".join(self.code_line_buf)
                if not re.match(r"^[ce]?ounter\(line", line):
                    self.code_lines.append(line)
                self.code_line_buf = []
            self.code_depth -= 1
            if self.code_depth == 0:
                fence = f"\n```{self.code_lang}\n" + "\n".join(self.code_lines) + "\n```\n"
                self.content_parts.append(fence)
        elif tag in BLOCK_TAGS:
            self.content_parts.append("\n")

    def handle_data(self, data):
        if self.title_depth:
            self.title_parts.append(data)
        if self.author_depth:
            self.author_parts.append(data)
        if self.time_depth:
            self.time_parts.append(data)
        if self.content_depth and not self.skip_depth:
            if self.code_depth:
                if not self.in_line_index_depth:
                    self.code_line_buf.append(data)
            else:
                self.content_parts.append(data)


def extract_publish_time(dom_time_text, html_str):
    """提取发布时间：优先 DOM 文本，其次内联脚本时间戳（参考 OpenCLI clis/weixin/download.js）。"""
    text = " ".join((dom_time_text or "").split())
    if text:
        return text
    for pattern in (VAR_CT_RE, CREATE_TIME_JS_RE, CREATE_TIME_DIRECT_RE):
        match = pattern.search(html_str)
        if not match:
            continue
        raw = next((group for group in match.groups() if group), "")
        if raw.isdigit() and len(raw) in (10, 13):
            seconds = int(raw) / 1000 if len(raw) == 13 else int(raw)
            return local_time(seconds)
    return None


def article_id_from_url(url):
    """从公众号链接生成稳定 ID。"""
    parsed = urlsplit(url)
    params = parse_qs(parsed.query)
    if params.get("__biz") and params.get("mid"):
        return f"{params['__biz'][0]}:{params['mid'][0]}:{params.get('idx', ['1'])[0]}"
    slug = parsed.path.strip("/").split("/")[-1]
    return slug or url


def clean_content_lines(parts):
    """规范化正文换行与空白，保留代码块结构。"""
    text = unescape("".join(parts))
    lines, in_code = [], False
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            lines.append(stripped)
        elif in_code:
            lines.append(raw_line.rstrip())
        elif stripped:
            lines.append(" ".join(raw_line.split()))
    return "\n".join(lines)


def parse_wechat_article(html_str, url, raw=False):
    """解析公众号文章 HTML 为统一 topic 结构。"""
    plain_text, _, _ = html_digest(html_str)
    issue = detect_wechat_access_issue(plain_text, html_str)
    if issue == "verification":
        raise ChallengeError("微信触发环境异常验证，自动等待未通过；请在本地浏览器打开文章完成验证。")
    if issue == "not_found":
        raise NotFoundError("文章已被删除、违规或暂无法查看。")
    parser = _WeChatArticleParser()
    parser.feed(html_str)
    title = " ".join(unescape("".join(parser.title_parts)).split())
    if not title:
        og_match = META_OG_TITLE_RE.search(html_str)
        title = unescape(og_match.group(1)).strip() if og_match else ""
    author = " ".join(unescape("".join(parser.author_parts)).split())
    if not author or author == "Name cleared":
        nick_match = VAR_NICKNAME_RE.search(html_str)
        author = unescape(nick_match.group(1)).strip() if nick_match else ""
    created = extract_publish_time("".join(parser.time_parts), html_str)
    body = clean_content_lines(parser.content_parts)
    if not body and not title:
        raise SessionError("未能从页面解析出公众号文章标题或正文（#js_content 缺失）。")
    links = list(dict.fromkeys(parser.links))
    result = {
        "id": article_id_from_url(url), "title": title, "url": url,
        "created": created, "tags": [author] if author else [],
        "posts_count": 1, "read_count": 1, "missing_post_ids": [], "complete": True,
        "note": "微信公众号网页端不公开返回评论列表，仅读取正文。", "related": [],
        "posts": [{"n": 1, "author": author or None, "time": created, "reactions": None,
                   "reply_to": None, "text": body, "links": links, "images": parser.images}],
    }
    if raw:
        result["raw"] = {"title": title, "author": author, "html_length": len(html_str)}
    return result


def fetch_article_http(url, proxy):
    """优先直连 HTTP 读取公众号文章（国内站默认不走代理）。"""
    opener = build_opener(ProxyHandler({"http": proxy, "https": proxy} if proxy else {}))
    try:
        with opener.open(Request(url, headers=HTTP_HEADERS), timeout=HTTP_TIMEOUT) as response:
            return response.read().decode("utf-8", "replace")
    except HTTPError as error:
        raise SessionError(f"读取文章返回 HTTP {error.code}。") from None
    except (URLError, TimeoutError, ConnectionError) as error:
        raise SessionError(f"读取文章网络错误（{type(error).__name__}）。") from None


def fetch_article_browser(url, proxy):
    """遇环境异常验证时在真实 Chrome 中等待自动放行（参考 OpenCLI awaitWechatArticle）。"""
    if not find_chrome():
        raise ChallengeError("微信要求环境验证，且本机未安装 Google Chrome。")
    with session_lock():
        check_cooldown()
        profile = STATE_DIR / "anonymous-profile"
        with browser_session(profile, proxy) as session:
            page = session.context.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=REQUEST_TIMEOUT)
            deadline = time.monotonic() + VERIFY_WAIT_S
            while True:
                page.wait_for_timeout(int(VERIFY_POLL_S * 1000))
                html_str = page.content()
                plain_text = page.evaluate("() => document.body ? document.body.innerText : ''")
                if detect_wechat_access_issue(plain_text, html_str) != "verification":
                    return html_str
                if time.monotonic() >= deadline:
                    record_challenge()
                    raise ChallengeError("微信环境异常验证在 15 秒内未自动放行，请用户核实后再试。")


def read_topic(target, proxy, raw=False):
    """读取单篇公众号文章；直连遇环境异常时自动用真实 Chrome 等一次放行。"""
    url = normalize_wechat_url(target)
    html_str = fetch_article_http(url, proxy)
    try:
        return parse_wechat_article(html_str, url, raw=raw)
    except ChallengeError:
        html_str = fetch_article_browser(url, proxy)
        return parse_wechat_article(html_str, url, raw=raw)


def clean_sogou_text(value):
    """清理搜狗搜索结果中的高亮控制符与多余空白。"""
    return " ".join(HIGHLIGHT_CHARS.sub("", value or "").split())


def format_sogou_time(item_data, vm):
    """从搜狗卡片提取发布日期，优先时间戳再回退日期文本。"""
    pub_ts = item_data.get("pub_time")
    if isinstance(pub_ts, (int, float)) and pub_ts > 0:
        return local_time(pub_ts)
    return clean_sogou_text(vm.get("publishTime") or item_data.get("pub_time_str") or item_data.get("showdate") or "") or None


def extract_sogou_cards(html_str):
    """从搜狗新版 iweixin 的 Next.js RSC 数据流中提取 initialCards 与 has_more。"""
    decoder = json.JSONDecoder()
    for chunk in NEXT_PUSH_RE.findall(html_str):
        try:
            text = json.loads('"' + chunk + '"')
        except json.JSONDecodeError:
            text = chunk
        if '"initialCards"' not in text:
            continue
        match = re.search(r'"initialCards"\s*:\s*\[', text)
        if not match:
            continue
        cards, _ = decoder.raw_decode(text[match.end() - 1:])
        more_match = re.search(r'"initialHasMore"\s*:\s*(true|false)', text)
        has_more = (more_match.group(1) == "true") if more_match else False
        return cards, has_more
    return None, False


def parse_sogou_iweixin(html_str, query, raw=False):
    """解析搜狗新版微信垂直搜索 HTML，区分正常结果、登录拦截、验证码和零命中。"""
    plain_text, _, _ = html_digest(html_str)
    if SOGOU_CAPTCHA_HINT in plain_text:
        record_challenge()
        raise ChallengeError("搜狗微信触发图形验证码；停止本站重试，先用公开索引继续或运行 login 人工恢复。")
    cards, has_more = extract_sogou_cards(html_str)
    if cards is None:
        if SOGOU_LOGIN_PROMPT in plain_text:
            raise NotLoggedInError("搜狗微信对该词要求登录后查看；请由用户运行 uv run scripts/weixin.py login 登录。")
        if SOGOU_EMPTY_HINT in plain_text:
            return {"query": query, "page": 1, "source": "搜狗微信搜索（iweixin）", "has_more": False, "topics": []}
        raise SessionError("未解析到搜狗微信搜索结果，页面结构或风控策略可能已变化。")
    topics = []
    for card in cards:
        data = (card or {}).get("data") or {}
        vm, item = data.get("vm") or {}, data.get("item") or {}
        extra = item.get("jsonData") or {}
        raw_url = vm.get("jumpUrl") or item.get("url") or extra.get("url") or ""
        if not raw_url:
            continue
        url = normalize_wechat_url(raw_url)
        title = clean_sogou_text(vm.get("title") or item.get("title") or extra.get("title"))
        author = clean_sogou_text(vm.get("authorName") or item.get("showname") or extra.get("author_name"))
        summary = clean_sogou_text(vm.get("summary") or item.get("content") or extra.get("summary"))
        created = format_sogou_time(extra | item, vm)
        topics.append({
            "id": article_id_from_url(url), "title": title, "url": url,
            "posts_count": 1, "created": created, "last_posted": created,
            "tags": [author] if author else [],
            "hits": [{"n": 1, "author": author or None, "reactions": None, "blurb": excerpt(summary)}],
        })
    result = {"query": query, "page": 1, "source": "搜狗微信搜索（iweixin）", "has_more": has_more, "topics": topics}
    if raw:
        result["raw"] = {"card_count": len(cards)}
    return result


def validate_home(page, response):
    """搜狗首页必须有响应，且没有限流或验证码。"""
    if response is None:
        raise SessionError("搜狗首页未返回响应。")
    if response.status == 429:
        SITE.record_rate_limit(response.all_headers())
        raise RateLimitError("搜狗首页返回 HTTP 429，已记录冷却时间。")
    if SOGOU_CAPTCHA_HINT in page.content():
        record_challenge()
        raise ChallengeError("搜狗首页触发验证码，请用户通过 login 恢复。")


def fetch_search_page(session, query, manual=False):
    """每会话只加载一次搜狗首页，再在同页发同源请求读取微信搜索结果。"""
    page = SITE.data_page(session, manual, validate_home)
    path = f"{SOGOU_SEARCH_PATH}?" + urlencode({"tab": "weixin_vertical", "query": query})
    response = SITE.page_fetch(page, path, HTML_ACCEPT, manual)
    if response.status == 429:
        SITE.record_rate_limit(response.headers)
        raise RateLimitError("搜狗搜索返回 HTTP 429，已记录冷却时间。")
    if response.status != 200:
        raise SessionError(f"搜狗搜索返回 HTTP {response.status}。")
    return response.body


def is_sogou_logged_in(html_str):
    """根据页面是否还包含登录拦截或顶部“反馈 登录 网页”判断搜狗会话状态。"""
    plain_text, _, _ = html_digest(html_str)
    if SOGOU_CAPTCHA_HINT in plain_text:
        record_challenge()
        raise ChallengeError("搜狗微信触发图形验证码；请通过 login 恢复。")
    if SOGOU_LOGIN_PROMPT in plain_text or "立即登录" in plain_text:
        return False
    return not re.search(r"反馈\s+登录\s+网页", plain_text)


def active_search_profile():
    """优先使用已建立的登录配置目录，否则使用匿名配置目录。"""
    logged_profile = STATE_DIR / "chrome-profile"
    if logged_profile.exists():
        return logged_profile, True
    return STATE_DIR / "anonymous-profile", False


def login(session, anonymous=False):
    """打开可见 Chrome 窗口，由用户完成搜狗登录或验证码，验证后保存会话。"""
    page = session.context.new_page()
    SITE.wait_for_request(manual=True)
    target_query = "AI" if anonymous else "Claude Code"
    target_url = f"{SOGOU_BASE_URL}{SOGOU_SEARCH_PATH}?" + urlencode({"tab": "weixin_vertical", "query": target_query})
    page.goto(target_url, wait_until="domcontentloaded", timeout=REQUEST_TIMEOUT)
    page.wait_for_timeout(HOME_SETTLE_MS)
    LOGGER.info("请在弹出的 Chrome 窗口中完成验证码或点击右上角“登录”；确认生效后自动保存，最长等待 10 分钟。")

    def check(current):
        html_str = current.content()
        plain_text = current.evaluate("() => document.body ? document.body.innerText : ''")
        if SOGOU_CAPTCHA_HINT in plain_text:
            return None
        if anonymous:
            cards, _ = extract_sogou_cards(html_str)
            if cards is not None or SOGOU_EMPTY_HINT in plain_text:
                SITE.clear_challenge()
                return {"verified": True, "anonymous": True}
        elif SOGOU_LOGIN_PROMPT not in plain_text and "立即登录" not in plain_text and not re.search(r"反馈\s+登录\s+网页", plain_text):
            SITE.clear_challenge()
            return {"logged_in": True, "profile": "chrome-profile"}
        return None

    return SITE.wait_for_login(session, page, check, LOGIN_TIMEOUT)

def check_status(proxy):
    """检查当前搜狗搜索会话与文章直连可用性。"""
    profile, has_login_profile = active_search_profile()
    result = {
        "has_login_profile": has_login_profile,
        "profile_dir": str(profile),
        "article_direct_read": "supported",
    }
    if not has_login_profile:
        result["logged_in"] = False
        result["note"] = "当前使用匿名会话：部分关键词可直接搜索，遇到登录限制词需运行 login。"
        return result
    with browser_session(profile, proxy) as session:
        html_str = fetch_search_page(session, "程序员")
        result["logged_in"] = is_sogou_logged_in(html_str)
    return result


def run_search(args, proxy):
    """执行搜狗微信搜索。新版 iweixin 仅返回第 1 页（最多约 10 条）。"""
    if args.page > 1:
        raise SessionError("搜狗新版微信垂直搜索（iweixin）目前仅提供第 1 页结果（每页最多约 10 条），不支持翻页。")
    profile, _ = active_search_profile()
    with browser_session(profile, proxy) as session:
        html_str = fetch_search_page(session, args.query)
        return parse_sogou_iweixin(html_str, args.query, raw=args.raw)


def execute(args, proxy):
    """按子命令调度执行，文章直连不抢占搜索锁。"""
    if args.command == "topic":
        if len(args.targets) > MAX_TARGETS:
            raise SessionError(f"一次最多读取 {MAX_TARGETS} 篇公众号文章。")
        topics = []
        for target in args.targets:
            try:
                topics.append(read_topic(target, proxy, raw=args.raw))
            except SessionError as error:
                topics.append({"id": target, "error": str(error)})
        return {"topics": topics}
    if not find_chrome():
        raise SessionError("未找到 Google Chrome：微信公众号搜索与验证需要本机安装 Chrome。")
    with session_lock():
        check_cooldown(manual=args.command == "login")
        if args.command == "status":
            return check_status(proxy)
        if args.command == "login":
            if not sys.stdin.isatty():
                raise SessionError("请由用户在本机终端运行 uv run scripts/weixin.py login 完成登录或验证。")
            profile = STATE_DIR / ("anonymous-profile" if args.anonymous else "chrome-profile")
            with browser_session(profile, proxy, visible=True) as session:
                return login(session, anonymous=args.anonymous)
        return run_search(args, proxy)


def parse_args():
    """解析命令行，命令结构与 linuxdo.py 保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="国内站默认不走代理；只在必须时显式指定")
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="附带调试摘要信息")
    commands = parser.add_subparsers(dest="command", required=True)
    login_parser = commands.add_parser("login")
    login_parser.add_argument("--anonymous", action="store_true", help="仅恢复匿名搜狗搜索验证码")
    commands.add_parser("status")
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=int, default=1)
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("targets", nargs="+", help="公众号文章链接（mp.weixin.qq.com/s/...）")
    topic_parser.add_argument("--all", action="store_true", help="与其他站兼容；公众号文章网页不返回评论")
    return parser.parse_args()


def failure_result(args, error):
    """输出结构化失败与公开检索建议，不把拦截伪装成零命中。"""
    kind = "session_error"
    if isinstance(error, ChallengeError):
        kind = "challenge"
    elif isinstance(error, NotLoggedInError):
        kind = "not_logged_in"
    elif isinstance(error, RateLimitError):
        kind = "rate_limited"
    elif isinstance(error, NotFoundError):
        kind = "not_found"
    result = {"ok": False, "error_type": kind, "message": str(error)}
    if kind in {"challenge", "not_logged_in", "rate_limited"} and getattr(args, "command", "") == "search":
        result["fallback"] = {
            "kind": "web_search",
            "query": f"site:mp.weixin.qq.com {getattr(args, 'query', '').strip()}".strip(),
            "coverage": "公开搜索对微信公众号存在延迟与爬虫屏蔽（如必应常退化），命中片段不等同正文。",
        }
    return result


def main():
    """运行 CLI，不输出任何敏感凭据。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    logging.getLogger("scrapling").setLevel(logging.ERROR)
    args = parse_args()
    if args.command != "topic" and not require_writable(STATE_DIR, args.output):
        return 2
    try:
        emit(execute(args, args.proxy), args.output)
        return 0
    except SessionError as error:
        emit(failure_result(args, error), args.output)
        LOGGER.error("%s", error)
        return 2
    except Exception as error:
        LOGGER.error("执行失败（%s）；未输出异常详情。", describe_error(error))
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
