"""需要真实 Chrome 的站点共用：会话目录、跨进程锁、限速与冷却、独立浏览器会话、页面内同源请求、截获页面响应。

路线以 linuxdo.py 实测为准：每站一个独立 Chrome 配置（不导入日常浏览器的 Cookie），先打开本站正常网页，
再从同一页面发同源只读请求；请求跨进程串行并保持间隔；限流与验证写入 rate.json 冷却，后续命令在启动浏览器前停止。
页面内自发请求会被拦的站（如抖音），改用 Capture 读取网页自己发出的请求的响应。

各站创建一个 Site，脚本里只保留本站特有的地址、登录判断与解析。
"""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import os
from pathlib import Path
import time
from urllib.parse import urlparse

from patchright.sync_api import Error as BrowserError
from scrapling.fetchers import StealthySession

from common import load_config, protect_state_dir

if os.name == "nt":
    import msvcrt
else:
    import fcntl


READ_REQUEST = """async ({path, headers, timeout}) => {
    const response = await fetch(path, {
        method: 'GET', credentials: 'same-origin', headers,
        signal: AbortSignal.timeout(timeout)
    });
    return {status: response.status, url: response.url, body: await response.text(), headers: {
        'content-type': response.headers.get('content-type') || '',
        'cf-mitigated': response.headers.get('cf-mitigated') || '',
        'retry-after': response.headers.get('retry-after') || ''
    }};
}"""
VIEWPORT = {"width": 1440, "height": 900}
CAPTURE_POLL_MS = 250
LOGIN_POLL_SECONDS = 3
ERROR_DETAIL_LENGTH = 200
WINDOW_CLOSED = "登录窗口已关闭，尚未检测到登录；重新运行 login。"


class SessionError(RuntimeError):
    """可汇报的会话、响应或限流错误，不包含凭据；kind 即输出里的 error_type。"""

    kind = "session_error"


class ChallengeError(SessionError):
    """验证页、验证码或站点判定请求异常。"""

    kind = "challenge"


class NotLoggedInError(SessionError):
    """服务器未识别为登录用户。"""

    kind = "not_logged_in"


class NotFoundError(SessionError):
    """内容不存在、已删除或无权查看。"""

    kind = "not_found"


class RateLimitError(SessionError):
    """服务端限流或尚未结束的冷却期。"""

    kind = "rate_limited"


class BadInputError(SessionError):
    """认不出的链接或 ID。"""

    kind = "bad_input"


def describe_error(error):
    """未预料异常的日志描述：浏览器层异常附第一行信息（不含 Cookie），其他异常只给类型名。"""
    if isinstance(error, BrowserError):
        first_line = (str(error).strip().splitlines() or [""])[0][:ERROR_DETAIL_LENGTH]
        return f"{type(error).__name__}: {first_line}"
    return type(error).__name__


@dataclass
class ReadResponse:
    """只保留正文及分类需要的响应头，不返回 Cookie 或认证头。"""

    status: int
    body: str
    headers: dict
    url: str = ""

    def json(self):
        """解析业务 JSON。"""
        return json.loads(self.body)


def try_lock(lock_file):
    """尝试非阻塞取得锁，成功返回 True。"""
    try:
        if os.name == "nt":
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def retry_after_seconds(value, minimum):
    """解析 Retry-After（秒数或 HTTP 日期），不足 minimum 时取 minimum。"""
    try:
        delay = float(value)
    except (TypeError, ValueError):
        try:
            delay = (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError):
            delay = minimum
    return max(minimum, delay)


@dataclass
class Site:
    """一个站点的会话参数与共用操作。

    direct 为真表示国内站：未显式给代理时，Chrome 加 --no-proxy-server，不走系统代理。
    headful_key 是本机配置里强制可见窗口的键（Linux.do 服务器部署用）。
    """

    name: str
    state_dir: Path
    base_url: str
    direct: bool = False
    min_interval: float = 10
    rate_limit_pause: float = 300
    challenge_pause: float = 300
    lock_wait: float = 180
    request_timeout: int = 30000
    home_settle_ms: int = 5000
    headful_key: str = ""
    challenge_hint: str = "需要立即恢复时由用户运行 login。"

    def prepare_state(self):
        """创建仅供本工具使用的状态目录，并限制凭据目录的本地权限。"""
        if not protect_state_dir(self.state_dir):
            raise SessionError("无法保护会话目录权限，已停止。")

    @contextmanager
    def session_lock(self):
        """跨进程独占会话；被占用时排队等待，超过 lock_wait 秒才报错。"""
        self.prepare_state()
        with (self.state_dir / "session.lock").open("a+b") as lock_file:
            lock_file.seek(0, os.SEEK_END)
            if lock_file.tell() == 0:
                lock_file.write(b"0")
                lock_file.flush()
            lock_file.seek(0)
            deadline = time.monotonic() + self.lock_wait
            while not try_lock(lock_file):
                if time.monotonic() >= deadline:
                    raise SessionError(f"等待 {self.lock_wait:g} 秒后会话仍被其他任务占用，请稍后重试。")
                time.sleep(1)
            try:
                yield
            finally:
                lock_file.seek(0)
                if os.name == "nt":
                    msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(lock_file, fcntl.LOCK_UN)

    def read_rate_state(self):
        """读取请求时间与冷却记录；此文件不存 Cookie 或认证头。"""
        target = self.state_dir / "rate.json"
        return json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}

    def write_rate_state(self, data):
        """原子保存请求时间与冷却记录。"""
        self.state_dir.mkdir(parents=True, exist_ok=True)
        target = self.state_dir / "rate.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(data), encoding="utf-8")
        temporary.replace(target)

    def check_cooldown(self, manual=False):
        """读取持久冷却；手动 login 只放行验证冷却，不能绕过限流。"""
        data = self.read_rate_state()
        now = time.time()
        if data.get("blocked_until", 0) > now:
            raise RateLimitError(f"{self.name}限流冷却中，约 {int(data['blocked_until'] - now) + 1} 秒后再使用。")
        if not manual and data.get("challenge_until", 0) > now:
            raise ChallengeError(f"{self.name}上次遇到验证，冷却中，约 {int(data['challenge_until'] - now) + 1} 秒后再用；"
                                 + self.challenge_hint)
        return data

    def wait_for_request(self, manual=False):
        """跨调用、跨宿主限速；冷却期内直接停止。"""
        data = self.check_cooldown(manual)
        elapsed = time.time() - data.get("last_request", 0)
        time.sleep(min(self.min_interval, max(0, self.min_interval - elapsed)))
        self.write_rate_state(data | {"last_request": time.time()})

    def record_rate_limit(self, headers):
        """遵守 Retry-After，至少冷却 rate_limit_pause 秒。"""
        delay = retry_after_seconds((headers or {}).get("retry-after", ""), self.rate_limit_pause)
        self.write_rate_state(self.read_rate_state() | {"last_request": time.time(), "blocked_until": time.time() + delay})

    def record_challenge(self):
        """记录验证冷却，后续命令在启动浏览器前停止。"""
        self.write_rate_state(self.read_rate_state() | {"challenge_until": time.time() + self.challenge_pause})

    def clear_challenge(self):
        """用户在 login 窗口里亲自完成验证后解除验证冷却（限流冷却保留）。"""
        data = self.read_rate_state()
        data.pop("challenge_until", None)
        self.write_rate_state(data)

    @contextmanager
    def browser_session(self, profile, proxy="", visible=False):
        """持久独立会话；不同 profile 互相隔离，不导入外部 Cookie。

        用户关掉登录窗口后，Scrapling 退出时关闭上下文会再抛「目标已关闭」，覆盖真正的原因；
        这种关闭异常忽略即可（它的 close 用 finally 释放了其余资源）。
        """
        session = self.start_session(profile, proxy, visible)
        session.__enter__()
        try:
            yield session
        finally:
            try:
                session.__exit__(None, None, None)
            except BrowserError:
                pass

    def start_session(self, profile, proxy, visible):
        """按站点参数构造 StealthySession（尚未启动）。"""
        config = load_config()
        if config.get("linuxdo_display"):
            os.environ["DISPLAY"] = config["linuxdo_display"]
        visible = visible or bool(self.headful_key and config.get(self.headful_key, False))
        flags = ["--no-proxy-server"] if self.direct and not proxy else []
        return StealthySession(
            user_data_dir=str(profile), real_chrome=True, headless=not visible,
            proxy=proxy or None, google_search=False, retries=1,
            solve_cloudflare=False, timeout=self.request_timeout, wait=500,
            extra_flags=flags, additional_args={"viewport": VIEWPORT},
        )

    def has_cookie(self, session, names):
        """只判断本工具浏览器里是否有指定的非空 Cookie，不输出值。"""
        return any(cookie["name"] in names and cookie["value"] for cookie in session.context.cookies(self.base_url))

    def wait_for_login(self, session, page, check, timeout):
        """等用户在可见窗口里登录或验证；check(page) 返回结果即结束，返回假值则继续等。

        用户扫码后网页可能跳转、打开新标签或关掉原标签，所以每轮都换到上下文里仍开着的最新页面再检查；
        单页的浏览器异常只让本轮作废，不中断等待。整个窗口都关了才报错。
        """
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            page = live_page(session, page)
            try:
                result = check(page)
            except BrowserError:
                result = None
                live_page(session, page)
            if result:
                return result
            time.sleep(LOGIN_POLL_SECONDS)
        raise NotLoggedInError("等待登录超时；下次运行 login 继续，不需要复制 Cookie。")

    def data_page(self, session, manual=False, validate=None):
        """每个浏览器会话只加载一次首页，后续请求沿用同一网页。

        validate(page, response) 由各站检查首页（验证页、跳登录页等），不通过时抛错。
        """
        for page in session.context.pages:
            if page.url.startswith(self.base_url + "/"):
                return page
        self.wait_for_request(manual)
        page = session.context.new_page()
        response = page.goto(self.base_url + "/", wait_until="domcontentloaded", timeout=self.request_timeout)
        page.wait_for_timeout(self.home_settle_ms)
        if validate:
            validate(page, response)
        return page

    def page_fetch(self, page, path, headers=None, manual=False):
        """从已打开的本站网页发起同源只读 GET，保留 Chrome 自动更新的会话。"""
        if not path.startswith("/") or path.startswith("//") or "\\" in path:
            raise SessionError("只接受本站相对路径。")
        self.wait_for_request(manual)
        data = page.evaluate(READ_REQUEST, {"path": path, "headers": headers or {}, "timeout": self.request_timeout})
        return ReadResponse(**data)


def live_page(session, page):
    """返回仍开着的页面：原页面优先，否则上下文里最新的一页；窗口全关时报 SessionError。"""
    try:
        pages = [item for item in session.context.pages if not item.is_closed()]
        if pages:
            session.context.cookies()
    except BrowserError:
        pages = []
    if not pages:
        raise SessionError(WINDOW_CLOSED)
    return page if page in pages else pages[-1]


class Capture:
    """收集页面自己发出的、路径完全匹配的接口响应（用于页面内自发请求会被拦的站）。

    host 为空时不限主机。responses[path] 按到达顺序保存 ReadResponse。
    """

    def __init__(self, page, paths, host=None):
        self.page, self.host = page, host
        self.responses = {path: [] for path in paths}
        page.on("response", self._on_response)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def _on_response(self, response):
        parsed = urlparse(response.url)
        if parsed.path not in self.responses or (self.host and parsed.hostname != self.host):
            return
        try:
            body = response.text()
        except Exception:
            body = ""
        self.responses[parsed.path].append(ReadResponse(response.status, body, dict(response.headers), response.url))

    def json(self, path):
        """该路径所有 200 响应解析出的 JSON，跳过空正文和非 JSON。"""
        bodies = []
        for response in self.responses[path]:
            if response.status == 200:
                try:
                    bodies.append(response.json())
                except ValueError:
                    pass
        return bodies

    def wait(self, required, timeout, stop=None):
        """等到 required 中任一路径有响应，或 stop() 为真，或超时；返回是否等到响应。"""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if any(self.responses[path] for path in required):
                return True
            if stop and stop():
                return False
            self.page.wait_for_timeout(CAPTURE_POLL_MS)
        return False

    def close(self):
        """停止监听。"""
        self.page.remove_listener("response", self._on_response)
