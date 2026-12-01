"""B 站与 YouTube 脚本共用：yt-dlp 调用、字幕解析、Cookie 文件与统一的帖子结构。

视频按帖子处理：1 楼是视频简介，附带元信息与带时间戳的字幕；之后的楼层是评论。
只取文字，不下载视频、不看画面；画面问题交给专门的看视频技能。
"""

from http.cookiejar import LoadError, MozillaCookieJar
import re
import shutil

from common import STATE_ROOT, excerpt, local_time, protect_state_dir


MAX_TARGETS = 3
DEFAULT_COMMENTS = 20
ALL_COMMENTS = 100
SOCKET_TIMEOUT = 30
# 字幕按约 20 秒合并成一段，既保留时间点，又不把逐句字幕整份塞进上下文
SEGMENT_SECONDS = 20
CUE_TIME = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})[.,]\d{3}\s+-->")
MARKUP = re.compile(r"<[^>]+>|\{\\[^}]*\}")
ERROR_PATTERNS = (
    ("blocked", ("sign in to confirm", "not a bot", "412", "-352", "captcha")),
    ("rate_limited", ("429", "too many requests")),
    ("login_required", ("login", "logged in", "members-only", "需要登录")),
    ("not_found", ("private video", "video unavailable", "does not exist", "has been removed", "404")),
    ("network", ("timed out", "urlopen error", "connection", "ssl", "eof occurred")),
)


class VideoError(RuntimeError):
    """可汇报的失败，带分类（blocked、rate_limited、login_required、not_found、network 等）。"""

    def __init__(self, kind, message):
        super().__init__(f"{kind}: {message}")
        self.kind = kind
        self.message = message


def classify(message):
    """按错误文本归类；认不出时归为 request_failed。"""
    lowered = message.lower()
    for kind, needles in ERROR_PATTERNS:
        if any(needle in lowered for needle in needles):
            return kind
    return "request_failed"


def cookie_file(site):
    """本机会话文件（Netscape 格式，yt-dlp 与脚本共用）。"""
    return STATE_ROOT / site / "cookies.txt"


def load_cookies(site):
    """读取本机会话；文件不存在或损坏时返回空的 Cookie 容器。"""
    jar = MozillaCookieJar(str(cookie_file(site)))
    if cookie_file(site).exists():
        try:
            jar.load(ignore_discard=True, ignore_expires=True)
        except (LoadError, OSError):
            pass
    return jar


def protect_dir(path):
    """创建仅当前用户和系统可访问的会话目录（与 X 会话目录同一做法）。"""
    if not protect_state_dir(path):
        raise VideoError("state_permissions", f"无法限制会话目录权限：{path}")


def ydl_options(site, proxy):
    """yt-dlp 参数：只取信息不下载、单个分 P、有本机会话就带上。"""
    options = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True,
               "socket_timeout": SOCKET_TIMEOUT, "retries": 3, "extractor_retries": 2,
               "proxy": proxy or "",
               # 不开这两项时部分站点（如 B 站）不去取字幕；只取信息不下载，不会写文件
               "writesubtitles": True, "writeautomaticsub": True}
    if cookie_file(site).exists():
        options["cookiefile"] = str(cookie_file(site))
    # YouTube 需要 JS 运行时；yt-dlp 默认只认 deno，本机多数只有 node
    if shutil.which("deno") is None and shutil.which("node"):
        options["js_runtimes"] = {"node": {}}
    return options


def extract(url, options, pick_subtitle):
    """取视频信息和选中的字幕原文，返回 (info, 字幕来源说明, 字幕原文)。"""
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError

    try:
        with YoutubeDL(options) as ydl:
            info = ydl.extract_info(url, download=False)
            label, entry = pick_subtitle(info)
            if not entry:
                return info, label, ""
            text = entry.get("data") or ydl.urlopen(entry["url"]).read().decode("utf-8", "replace")
            return info, label, text
    except DownloadError as error:
        message = re.sub(r"^ERROR:\s*", "", str(error)).strip()
        raise VideoError(classify(message), message[:300]) from None


def parse_cues(text):
    """把 VTT/SRT 字幕解析为 [(秒, 文本)]，去掉标记和自动字幕的滚动重复。"""
    cues, current, last_line = [], None, ""
    for line in text.splitlines():
        match = CUE_TIME.match(line.strip())
        if match:
            hours, minutes, seconds = (int(part or 0) for part in match.groups())
            current = [hours * 3600 + minutes * 60 + seconds, []]
            cues.append(current)
            continue
        cleaned = " ".join(MARKUP.sub("", line).split())
        if current is None or not cleaned or cleaned.isdigit() or cleaned == last_line:
            continue
        current[1].append(cleaned)
        last_line = cleaned
    return [(start, " ".join(parts)) for start, parts in cues if parts]


def clock(seconds):
    """秒数转为 mm:ss 或 h:mm:ss。"""
    hours, rest = divmod(int(seconds), 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes:02d}:{secs:02d}"


def transcript_lines(text):
    """字幕原文合并为每段约 20 秒、以 [时间] 开头的文字稿。"""
    segments = []
    for start, words in parse_cues(text):
        if segments and start - segments[-1][0] < SEGMENT_SECONDS:
            segments[-1][1].append(words)
        else:
            segments.append([start, [words]])
    return [f"[{clock(start)}] {' '.join(parts)}" for start, parts in segments]


def comment_post(number, author, timestamp, likes, reply_to, text):
    """评论楼层，结构与论坛回复一致。"""
    return {"n": number, "author": author, "time": local_time(timestamp), "reactions": likes,
            "reply_to": reply_to, "text": text or "", "links": [], "images": 0}


def build_topic(video, comments, transcript_label, transcript_text):
    """组装与论坛 topic 相同的结构；视频字段放在顶层，评论放在 posts。

    video 需要：id、title、url、author、timestamp、description、duration、views、likes、
    comment_count、tags、chapters。评论只取热门前若干条，所以 complete 恒为假。
    """
    first = comment_post(1, video["author"], video["timestamp"], video["likes"], None, video["description"])
    posts = [first] + [dict(post, n=index) for index, post in enumerate(comments, start=2)]
    lines = transcript_lines(transcript_text) if transcript_text else []
    return {
        "id": video["id"], "title": video["title"], "url": video["url"],
        "created": local_time(video["timestamp"]), "tags": video.get("tags") or [],
        "duration": clock(video["duration"]) if video.get("duration") else None,
        "views": video.get("views"), "chapters": video.get("chapters") or [],
        "transcript_source": transcript_label + ("（解析为空）" if transcript_text and not lines else ""),
        "transcript": lines,
        "posts_count": (video.get("comment_count") or 0) + 1, "read_count": len(posts),
        "missing_post_ids": [], "complete": False, "related": [], "posts": posts,
    }


def search_item(item_id, title, url, author, timestamp, comment_count, summary, **extra):
    """搜索结果条目，字段与论坛 search 一致，另附时长、播放量等。"""
    return {"id": item_id, "title": title, "url": url, "author": author, "created": local_time(timestamp),
            "posts_count": (comment_count or 0) + 1 if comment_count is not None else None,
            "summary": excerpt(summary), **extra}
