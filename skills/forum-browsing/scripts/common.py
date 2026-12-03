"""论坛脚本共用部分：代理与本机配置、会话目录权限、HTML 转文本、时间换算、统一输出。"""

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


STATE_ROOT = Path(os.environ.get("FORUM_STATE_DIR") or Path.home() / ".forum-browsing")
CONFIG_FILE = STATE_ROOT / "config.json"
EXCERPT_LENGTH = 200
ISO_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def find_chrome():
    """返回本机 Google Chrome 的路径，未安装时返回 None（Linux.do 需要真实 Chrome）。"""
    candidates = {
        "win32": [Path(os.environ.get(name, "")) / "Google/Chrome/Application/chrome.exe"
                  for name in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA") if os.environ.get(name)],
        "darwin": [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")],
    }.get(sys.platform, [Path("/opt/google/chrome/chrome")])
    found = next((path for path in candidates if path.exists()), None)
    return found or (shutil.which("google-chrome") or shutil.which("google-chrome-stable"))


def process_user():
    """当前进程的真实 Windows 用户名。

    不用 getpass.getuser()：它读 USERNAME 等环境变量，部分宿主把 USERNAME 设成 SYSTEM，
    拿它调 icacls 会把当前用户自己的权限剥掉，脚本随即 PermissionError。
    """
    import ctypes

    buffer = ctypes.create_unicode_buffer(256)
    size = ctypes.c_ulong(len(buffer))
    if ctypes.windll.advapi32.GetUserNameW(buffer, ctypes.byref(size)) and buffer.value:
        return buffer.value
    return os.getlogin()


def protect_state_dir(path):
    """创建会话目录并限制为仅当前用户和 SYSTEM 可访问；失败返回 False，由调用方按本站方式报错。"""
    path = Path(path)
    path.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        path.chmod(0o700)
        return True
    result = subprocess.run(
        ["icacls", str(path), "/inheritance:r", "/grant:r",
         f"{process_user()}:(OI)(CI)F", "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW,
    )
    return result.returncode == 0


def load_config():
    """读取本机配置（如代理）；文件不存在时返回空配置。"""
    if not CONFIG_FILE.exists():
        return {}
    return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))


def resolve_proxy(cli_value):
    """代理优先级：命令行 > FORUM_PROXY > 本机配置 > HTTPS_PROXY/HTTP_PROXY > 不用代理。"""
    for value in (cli_value, os.environ.get("FORUM_PROXY"), load_config().get("proxy"),
                  os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")):
        if value:
            return value
    return ""


class _TextExtractor(HTMLParser):
    """收集正文文本、链接与图片数量；跳过表情图标。"""

    BLOCK_TAGS = {"p", "br", "div", "li", "blockquote", "aside", "pre", "h1", "h2", "h3", "h4", "tr"}

    def __init__(self):
        super().__init__()
        self.parts, self.links, self.images = [], [], 0

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in self.BLOCK_TAGS:
            self.parts.append("\n")
        if tag == "a" and attributes.get("href", "").startswith("http"):
            self.links.append(attributes["href"])
        if tag == "img" and "emoji" not in (attributes.get("class") or ""):
            self.images += 1

    def handle_data(self, data):
        self.parts.append(data)


def html_digest(html):
    """把 HTML 正文转为纯文本，并返回其中的外链与图片数。"""
    extractor = _TextExtractor()
    extractor.feed(html or "")
    lines = (" ".join(line.split()) for line in unescape("".join(extractor.parts)).splitlines())
    text = "\n".join(line for line in lines if line)
    return text, list(dict.fromkeys(extractor.links)), extractor.images


def excerpt(text, length=EXCERPT_LENGTH):
    """截取摘要，超长时以省略号结尾。"""
    text = " ".join((text or "").split())
    return text if len(text) <= length else text[:length] + "…"


def user_timezone():
    """用户所在时区：取本机配置的 utc_offset（如 "+08:00"），未配置时用系统时区。

    系统时区不一定是用户时区（例如机器设为美国时区，用户在国内），所以允许单独配置。
    """
    offset = load_config().get("utc_offset")
    if not offset:
        return None
    sign = -1 if offset.startswith("-") else 1
    hours, minutes = offset.lstrip("+-").split(":")
    return timezone(sign * timedelta(hours=int(hours), minutes=int(minutes)))


def local_time(value):
    """把 ISO 字符串、RFC 822 字符串或 Unix 时间戳换算为用户时区，便于按用户的“今天”判断。"""
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        moment = datetime.fromtimestamp(value, timezone.utc)
    elif ISO_DATE.match(value):
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    else:
        moment = parsedate_to_datetime(value)
    return moment.astimezone(USER_TIMEZONE).isoformat(timespec="minutes")


def emit(result, output_path):
    """写出 JSON 结果：给了路径就写文件，否则打印到标准输出。"""
    text = json.dumps(result, ensure_ascii=False, indent=1)
    if output_path:
        Path(output_path).write_text(text, encoding="utf-8")
        sys.stderr.write(f"结果已保存至 {output_path}\n")
    else:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        sys.stdout.write(text + "\n")


def require_writable(state_dir, output_path):
    """确认状态目录可写；不可写时输出 state_not_writable 并返回 False。

    限速记录、锁和登录会话都在状态目录里，多个窗口靠它共享冷却时间。
    沙箱（如 Codex 可写模式）通常只放行工作区，写这里会被拒绝；
    不要把 FORUM_STATE_DIR 改到临时目录绕过，那样会丢失登录、绕开共享限速。
    """
    probe = Path(state_dir) / ".write-probe"
    try:
        Path(state_dir).mkdir(parents=True, exist_ok=True)
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except OSError as error:
        emit({"ok": False, "error": "state_not_writable", "path": str(state_dir),
              "detail": f"{type(error).__name__}: {error.strerror or error}",
              "fix": "当前进程不能写状态目录，常见于沙箱运行。不要改用临时状态目录。"
                     "能申请提权时，申请提权后重跑同一条命令（如 Codex 自动档会自动审核放行）；"
                     "不能提权或被拒时，请主持人或用户把 ~/.forum-browsing 加为该成员的可写目录，"
                     "或改派给不受沙箱限制的成员（如 Claude Code）。"}, output_path)
        sys.stderr.write(f"state_not_writable: {state_dir}" + chr(10))
        return False


USER_TIMEZONE = user_timezone()
