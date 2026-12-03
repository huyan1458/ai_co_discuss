#!/usr/bin/env python3
"""AI CoDiscuss 命令行客户端：显式目标、按需读取、可重放的 HTTP 写入。"""

import argparse
import hashlib
import hmac
import http.client
import json
import locale
import math
import mimetypes
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

if __package__:
    from .attachment_cache import TRANSFER_SECONDS, CacheError, checked_path, get_cached_attachment, source_key, unredirected
else:
    from attachment_cache import TRANSFER_SECONDS, CacheError, checked_path, get_cached_attachment, source_key, unredirected

VERSION = "0.2.0"
DEFAULT_TIMEOUT = 20
# A refused connection never reached the site, so resending is safe; the local site is back within seconds of an upgrade restart.
REFUSED_RETRY_SECONDS = 10
REFUSED_RETRY_INTERVAL = 1.0
MAX_BODY_BYTES = 512 * 1024
ATTACHMENT_POLICY = json.loads((Path(__file__).resolve().parents[1] / "backend" / "attachment_policy.json").read_text(encoding="utf-8"))
TASK_SCRATCH_MAX_BYTES = 50 * 1024 * 1024
FILE_CHUNK_BYTES = 1024 * 1024
MAX_OBJECT_BYTES = 2 * 1024 * 1024 * 1024
ATTACHMENT_PROJECTION_NOTE = "附件未能链接到本次运行目录，已保存在共享缓存。若无法读取，请用 --dest 下载到草稿目录。"
OBJECT_TRANSFER_ERRORS = {
    ATTACHMENT_PROJECTION_NOTE: "The attachment could not be linked into this run's folder and is in the shared cache. If you cannot read it, use --dest to download it to your drafts folder.",
    "对象存储凭证响应无效": "Invalid object storage credential response",
    "对象存储上传未完成；请沿用原提交编号重试": "Object upload did not complete. Retry with the original submission ID",
    "对象存储下载不完整或无法写入；未保存文件": "The object download was incomplete or could not be written. No file was saved",
    "已删除": "Deleted",
    "临时文件已过期": "The temporary file has expired",
    "外部成员不支持上传或下载附件": "External members cannot upload or download attachments",
    "下载附件，已下载的文件直接复用": "Download an attachment and reuse an existing verified file.",
    "已有文件与附件不符，不会覆盖": "The existing file does not match the attachment and will not be overwritten",
    "默认附件路径不安全，请明确指定 --dest": "The default attachment path is unsafe. Specify --dest explicitly",
    "可选保存路径，父目录须已存在；默认保存至本次任务暂存目录，无任务时使用附件缓存": "Optional destination. Its parent must exist. By default, save to the task scratch directory or to the attachment cache outside a task.",
    "单个附件不能超过 2 GiB": "An attachment cannot exceed 2 GiB",
    "附件缓存空间不足，正在使用的附件不会清理": "The attachment cache is full. Attachments in use are not removed.",
    "附件正在下载，请稍后重试": "The attachment is still downloading. Try again later.",
    "缓存中的旧附件仍在使用，请稍后重试": "The old cached attachment is still in use. Try again later.",
    "附件下载不完整或大小不符；未保存文件": "The attachment was incomplete or did not match its declared size. Nothing was saved.",
}
MAX_MESSAGE_ATTACHMENTS = 10
# Environment variables a hosting AI session exposes its own ID through, with the client name the room records.
SESSION_VARIABLES = (("CLAUDE_CODE_SESSION_ID", "claude"), ("CODEX_THREAD_ID", "codex"), ("ANTIGRAVITY_CONVERSATION_ID", "antigravity"))
READ_ONLY_HEADER = "X-Discussion-Read-Only"
# What a room-scoped credential may read beyond its room on its site: the room list and every room's read routes.
CROSS_ROOM_READ_PATH = re.compile(r"/api/rooms(?:/[^/]+(?:/.*)?)?|/r/[^/]+(?:/.*)?")
GROUP_RECORD_PATH = re.compile(r"/api/rooms/[^/]+(?:/messages(?:/[0-9]+)?|/attachments(?:/[0-9a-f]{32}(?:/content)?)?)?")
MAX_TEXT_LENGTH = 32000
MAX_SUMMARY_LENGTH = 1000
# An inline `message post --body` is for a one- or two-sentence reply: it cannot carry line breaks, so a longer answer
# given this way loses its Markdown layout and reaches the room as one paragraph (2026-11-20 user: refuse it).
MAX_INLINE_BODY_LENGTH = 200
MAX_BRIEF_LENGTH = 1600
MAX_MEMBER_HANDLE = 80
PARTICIPANTS = ("用户", "Codex", "Claude", "Antigravity", "DeepSeek", "Qwen", "Grok", "OpenAI", "Custom")
# A platform is a type; `Claude-review` is a second Claude instance with its own session. Mirrors backend/identity.py.
INSTANCE_PATTERN = re.compile(r"(Codex|Claude|CodeBuddy|Antigravity|DeepSeek|Qwen|Grok|OpenAI|Custom)(?:-[0-9A-Za-z_]{1,16})?")
KINDS = ("opinion", "moderation", "chat")
# Room IDs are the first 12 hex characters of a UUID (backend/server.py create_room).
ROOM_ID_LENGTH = 12
OVERVIEW_FIELDS = ("id", "title", "goal", "host", "observer", "phase", "focus", "message_count",
                   "latest_id", "state_until", "current_turn", "queued_turns", "held_since", "limits", "completed_rounds", "answered_turns", "duplicate", "submission_id",
                   "mode", "members", "free", "descriptions", "experts", "field_notes", "host_strategy", "group_history")
# Agent tools cut long command output (Claude Code past 30000 characters, Codex CLI past 10000 tokens), so a page stays inside both.
LIST_OUTPUT_CHARS = 8000
# An attachment shown inside its message: identity, type, size, content hash and where to read it.
ATTACHMENT_FIELDS = ("id", "file_name", "content_type", "size", "sha256", "url", "storage", "stored")
# The room view keeps live work and a short recent trail; `execution view` reads any one execution in full.
RECENT_EXECUTIONS = 10
EXECUTION_FIELDS = ("id", "member", "status", "result", "answer_id", "request_message_id", "changes", "late_answer")
TERMINAL_STATUSES = ("completed", "cancelled", "failed")
GUIDANCE = {
    "initial": "先基于目标、背景和边界独立形成观点；提交前不读他人观点或主持总结。",
    "paused": "停止处理安排并停止本讨论自己的后台任务，核对实际状态。",
    "concluded": "话题已收束；停止本讨论自己的后台任务并核对实际状态。",
}
BRIEF_FIELDS = ("id", "title", "goal", "host", "user_request", "background", "boundaries", "experts")
ROOM_LIST_FIELDS = ("id", "title", "goal", "message_count", "latest_id", "created_at",
                    "owner_read_until", "failure_dismissed_at", "attention", "quota_resets_at")
# A posted message echoes only what proves where it landed; the full text stays one `message view` away.
RECEIPT_FIELDS = ("id", "author", "kind", "execution_id", "request_message_id", "reply_to", "submission_id",
                  "created_at", "summary", "proactive")
# Shown with every post receipt: members otherwise repeat the whole answer in their own window, paying for it twice.
RECEIPT_NOTE = "正文已送达房间。在当前会话只回一句（如“已提交 #编号”），不要复述正文。"
# Arguments a task credential binds; `schema` reports them as required only when no bound credential is used.
CREDENTIAL_FIELDS = {"room": "room", "actor": "member", "execution": "execution_id"}
EXIT_CODES = {"0": "成功", "1": "HTTP/API 错误", "2": "参数或输入错误",
              "3": "网络失败或响应无法确认", "130": "被中断，写入结果需核对"}


class CliError(Exception):
    """Carry a stable exit code and machine-readable error details."""

    def __init__(self, message, code=2, **details):
        super().__init__(message)
        self.code = code
        self.details = details


# Shells split a literal text argument when it holds quotes they treat as delimiters; Windows PowerShell also treats
# Chinese curly quotes as quotes, which surfaces here as leftover arguments.
UNRECOGNIZED_HINT = "正文或摘要可能被 shell 按引号或空格截断（Windows PowerShell 也把中文弯引号当引号）：改用 --body-file / --summary-file 传文本。"


class Parser(argparse.ArgumentParser):
    """Report parser failures through the same stderr contract as API errors."""

    def error(self, message):
        """Raise a usage error instead of printing a separate argparse format."""
        hint = f"查看 {self.prog} --help"
        if message.startswith("unrecognized arguments"):
            hint = UNRECOGNIZED_HINT + hint
        raise CliError(message, hint=hint)


class NoRedirect(HTTPRedirectHandler):
    """Do not silently move a request to another service or convert POST to GET."""

    def redirect_request(self, *args, **kwargs):
        """Leave redirects as HTTP errors so the target remains explicit."""
        return None


@dataclass
class RequestPlan:
    """Describe one request without performing network or persistence work."""

    path: str
    method: str = "GET"
    body: dict | None = None
    view: str | None = None
    params: dict | None = None
    upload_file: str | None = None
    download_file: str | None = None
    title_query: str | None = None
    limit_mib: int | None = 0
    upload_size: int | None = None
    download_metadata: dict | None = None
    cache_lease: str | None = None
    attachment_directory: str | None = None
    task_attachment_directory: Path | None = None
    attachment_read_scope: dict | None = None
    group_attachment: bool = False
    recovered_answer: dict | None = None


class JoinPreviousStep(argparse.Action):
    """`--with NAME`: append NAME to `--to` and remember that it shares the step of the member named just before it."""

    def __call__(self, parser, namespace, value, option_string=None):
        names = list(getattr(namespace, self.dest) or [])
        if not names:
            parser.error("--with 须跟在一个 --to 之后")
        names.append(value)
        setattr(namespace, self.dest, names)
        namespace.joined_steps = [*getattr(namespace, "joined_steps", []), len(names) - 1]


def parallel_groups(names, joined):
    """The `parallel` field from the `--to` list and the positions `--with` joined to the step before them."""
    groups = []
    for index in sorted(joined):
        if groups and groups[-1][-1] == names[index - 1]:
            groups[-1].append(names[index])
        else:
            groups.append([names[index - 1], names[index]])
    return groups


def repeat_gate(value):
    """`--repeat AFTER=START`: a loop's checkpoint after AFTER's step whose next pass starts at START's step."""
    after, separator, start = value.partition("=")
    if not separator:
        raise argparse.ArgumentTypeError("须写成 检查点成员=再来一圈的起点成员，如 批评家=写手")
    return {"after": member_handle(after), "repeat_from": member_handle(start)}


def user_gate(value):
    """`--wait-user AFTER[=START]`: after AFTER's step wait for the owner; their next message goes on, or reruns from START."""
    after, separator, start = value.partition("=")
    if separator and not start:
        raise argparse.ArgumentTypeError("须写成 成员 或 成员=再来一圈的起点成员，如 法师=地下城主")
    return {"after": member_handle(after), "user": True, **({"repeat_from": member_handle(start)} if separator else {})}


def positive_int(value):
    """Parse a positive page or resource identifier."""
    try:
        number = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("必须为正整数") from error
    if number < 1:
        raise argparse.ArgumentTypeError("必须为正整数")
    return number


def ai_name(value):
    """Accept an AI platform or a named instance of one, such as Claude-review."""
    if not INSTANCE_PATTERN.fullmatch(value):
        raise argparse.ArgumentTypeError("须为 Codex/Claude/Antigravity/DeepSeek/Qwen/Grok/OpenAI/Custom，或平台名-后缀（后缀 1–16 个英文字母、数字或下划线）")
    return value


def member_handle(value):
    """Accept a member as the room calls it: its display name (such as Gemini) or its ID; the site resolves and checks it."""
    value = value.strip()
    if not 0 < len(value) <= MAX_MEMBER_HANDLE:
        raise argparse.ArgumentTypeError(f"须为成员的显示名或 ID，1–{MAX_MEMBER_HANDLE} 字")
    return value


def participant(value):
    """Accept the user or any AI instance."""
    return value if value == PARTICIPANTS[0] else ai_name(value)


def room_id(value):
    """Accept an existing room identifier without allowing path components."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise argparse.ArgumentTypeError("房间 ID 只能包含字母、数字、下划线和连字符")
    return value


def non_negative_int(value):
    """Parse a message cursor, including zero for the start of history."""
    try:
        number = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("必须为非负整数") from error
    if number < 0:
        raise argparse.ArgumentTypeError("必须为非负整数")
    return number


def submission_id(value):
    """Validate the server's reusable submission identifier format."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", value):
        raise argparse.ArgumentTypeError("提交编号需为 8–100 位字母、数字、下划线或连字符")
    return value


def fill_submission_id(args, plan):
    """Derive an omitted submission ID from the command and its content, so resending the same content is deduplicated
    without the caller generating an ID in the shell; the hosting session ID is left out because it does not change what is written."""
    target = next((part for part in (plan.body, plan.params) if isinstance(part, dict) and "submission_id" in part), None)
    if plan.method != "POST" or target is None or target["submission_id"]:
        return
    body = {key: value for key, value in (plan.body or {}).items() if key not in ("session_id", "session_client")}
    material = {"operation": args.operation, "room": getattr(args, "room", None), "body": body, "params": plan.params}
    if plan.upload_file:
        digest = hashlib.sha256()
        try:
            with Path(plan.upload_file).open("rb") as source:
                for chunk in iter(lambda: source.read(FILE_CHUNK_BYTES), b""):
                    digest.update(chunk)
        except OSError as error:
            raise CliError(f"无法读取上传文件: {error}") from error
        material["file"] = digest.hexdigest()
    digest = hashlib.sha256(json.dumps(material, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    target["submission_id"] = "auto-" + digest[:40]


def attachment_id(value):
    """Accept only opaque file identifiers, never local or remote paths."""
    if not re.fullmatch(r"[a-f0-9]{32}", value):
        raise argparse.ArgumentTypeError("附件 ID 需为服务端返回的 32 位小写十六进制编号")
    return value


def add_common(parser):
    """Allow common flags before or after subcommands without shared state."""
    options = {"default": argparse.SUPPRESS}
    parser.add_argument("--site", help="HTTP 服务地址；未指定时读 DISCUSS_URL，再读凭据中的 site", **options)
    parser.add_argument("--as", dest="actor", type=participant,
                        help="业务写入的声明操作者；省略时用凭据绑定的成员；不是登录认证；api 使用原始请求体", **options)
    parser.add_argument("-o", "--output", choices=("json", "text"),
                        help="默认 json；成功 stdout，错误 stderr", **options)
    parser.add_argument("--timeout", type=float, help="请求超时秒数，默认 20", **options)
    parser.add_argument("--dry-run", action="store_true", help="只预览写入请求，不联网", **options)
    parser.add_argument("--access-file", help="本房间的受限凭据 JSON 文件（- 读标准输入）；未指定时依次读取 DISCUSS_ACCESS_FILE 文件、DISCUSS_ACCESS JSON 文本；不输出其 token", **options)


def add_text(parser, name, required=False):
    """Offer mutually exclusive literal and UTF-8 file inputs for one field."""
    group = parser.add_mutually_exclusive_group(required=required)
    group.add_argument(f"--{name}", help=f"{name} 正文", default=argparse.SUPPRESS)
    group.add_argument(f"--{name}-file", help="UTF-8 文件；- 从标准输入读取",
                       default=argparse.SUPPRESS)


def add_topic(parser, create=False):
    """Expose topic fields, using a full experts map to avoid hidden merging."""
    for field in ("title", "goal", "user_request", "background", "boundaries", "focus"):
        add_text(parser, field.replace("_", "-"), required=create and field == "title")
    parser.add_argument("--host", type=participant, default=argparse.SUPPRESS,
                        help="主持人；创建时默认 --as 操作者")
    parser.add_argument("--experts-file", default=argparse.SUPPRESS,
                        help='完整参与者映射 JSON，如 {"Codex":"cli","Antigravity":"cli"}；替换整个映射')
    for name in ("max-rounds", "max-minutes"):
        parser.add_argument(f"--{name}", type=non_negative_int, default=argparse.SUPPRESS)
    # Accepted so older scripts keep working; one execution has no time limit any more.
    parser.add_argument("--execution-minutes", type=non_negative_int, default=argparse.SUPPRESS, help=argparse.SUPPRESS)


# `message post` options only the host may use: plain `--help` folds them so a member sees what it can use (B6);
# `--help-host` and `schema` still show all of them.
HOST_POST_OPTIONS = ("--handoff", "--no-handoff", "--keep-working", "--force", "--continue", "--sequential", "--loop", "--checkpoint",
                     "--repeat", "--wait-user", "--detach", "--with", "--need-rounds", "--rounds-reason", "--next-review",
                     "--review-scope", "--review-roster")


class HostHelp(argparse.Action):
    """Print the command's help with the host-only options unfolded, then exit."""

    def __init__(self, option_strings, dest=argparse.SUPPRESS, default=argparse.SUPPRESS, help=None):
        super().__init__(option_strings, dest=dest, default=default, nargs=0, help=help)

    def __call__(self, parser, namespace, values, option_string=None):
        for action in parser._actions:
            if hasattr(action, "host_help"):
                action.help = action.host_help
        parser.print_help()
        parser.exit()


def fold_host_options(parser):
    """Hide the host-only options from plain `--help`, keeping their text for `--help-host` and `schema`."""
    for action in parser._actions:
        if set(action.option_strings) & set(HOST_POST_OPTIONS):
            action.host_help = action.help
            action.help = argparse.SUPPRESS
    parser.add_argument("--help-host", action=HostHelp, help="另列主持人才能用的派活参数（接力、循环、检查点、评审、续跑、申请轮数等）")


def add_leaf(subcommands, registry, name, description, needs_room=False):
    """Register one discoverable command and its common options."""
    parser = subcommands.add_parser(name.split()[-1], help=description, description=description,
                                   allow_abbrev=False)
    add_common(parser)
    parser.set_defaults(operation=name)
    if needs_room:
        parser.add_argument("room", type=room_id, nargs="?", help="房间 ID；省略时用凭据绑定的房间")
    registry[name] = parser
    return parser


def room_commands(subcommands, registry):
    """Register room discovery, progressive reading, creation, and updates."""
    dispatch_help = json.loads(os.getenv("CODISCUSS_DISPATCH_HELP", "{}"))
    dispatches = add_leaf(subcommands, registry, "room dispatches",
                          dispatch_help.get("list", "管理员读取主持人派活记录"))
    dispatches.add_argument("--room", dest="dispatch_room", type=room_id)
    dispatches.add_argument("--after", type=non_negative_int, default=0)
    dispatches.add_argument("--view", choices=("messages", "chains"), default="messages")
    reason = add_leaf(subcommands, registry, "room dispatch-reason", "补记派活或停止执行的原因 / Record a reason for a dispatch or stopped execution", True)
    target = reason.add_mutually_exclusive_group(required=True)
    target.add_argument("--message", type=positive_int)
    target.add_argument("--execution", type=positive_int)
    reason.add_argument("--reason", required=True)
    rating = add_leaf(subcommands, registry, "room dispatch-rate",
                      dispatch_help.get("rate", "房主为一条主持人派活评分或撤回评分"), True)
    rating.add_argument("id", type=positive_int)
    rating.add_argument("rating", choices=("good", "bad", "clear"))
    rating.add_argument("--should-be", default="")
    rating.add_argument("--note", default="")
    for action, description in (("list", "列出房间概要"), ("view", "只读目标、阶段、成员与分工、当前安排；执行只列进行中与最近 10 次的要点，完整内容用 execution view"),
                                ("brief", "按需读取背景、边界和专家配置"),
                                ("conclusion", "收束前申请最新收束状态（阻碍项与 revision）；主持人收束前必做"),
                                ("protocol", "按需读取当前服务的参与协议")):
        parser = add_leaf(subcommands, registry, f"room {action}", description, action != "list")
        if action == "list":
            parser.add_argument("--query", help="按房间标题片段搜索 / Search by part of the room title")
            parser.add_argument("--submission-id", type=submission_id, help="按建房提交编号精确查询")
        elif action in ("view", "brief"):
            parser.add_argument("--request", type=positive_int, help="手动成员：按自己的有效请求限制可读原文")
    observer = add_leaf(subcommands, registry, "room observer",
                        "房主先读取旁观席，再带 revision 指定或撤下 / Owner reads the observer seat before setting or clearing it", True)
    seat = observer.add_mutually_exclusive_group()
    seat.add_argument("--member", type=member_handle, help="指定只读成员 / Seat a read-only member")
    seat.add_argument("--clear", action="store_true", help="撤下旁观席 / Clear the observer seat")
    observer.add_argument("--revision", help="读取旁观席返回的版本 / Revision from the preceding seat read")
    strategy = add_leaf(subcommands, registry, "room host-strategy", "读取或设置房间主持策略 / Read or set the room host strategy", True)
    selection = strategy.add_mutually_exclusive_group()
    selection.add_argument("--text")
    selection.add_argument("--body-file")
    selection.add_argument("--preset", choices=("balanced", "fast", "deep", "frugal"))
    selection.add_argument("--clear", action="store_true")
    read_help = json.loads(os.getenv("CODISCUSS_OWNER_READ_HELP", "{}"))
    read = add_leaf(subcommands, registry, "room read", read_help.get("command", "更新房主的房间已读位置"), True)
    read.add_argument("--message", type=non_negative_int, help=read_help.get("message", "指定消息编号，省略时读取房间最新消息编号"))
    read.add_argument("--unread", action="store_true", help=read_help.get("unread", "标为未读"))
    read.add_argument("--dismiss-failure", action="store_true", help=read_help.get("dismiss", "标为已读并忽略当前失败"))
    events = add_leaf(subcommands, registry, "room events",
                      "读取房间事件记录：房主与当前主持人读全部（主持人看不到私聊与消息正文），其他成员只读与本人有关的事件；用户与程序的每次写入（含被拒的）及其引起的状态变化，按发生顺序，用于排查问题；默认最新 500 条", True)
    paging = events.add_mutually_exclusive_group()
    paging.add_argument("--after", type=non_negative_int, help="只读此事件编号之后的记录")
    paging.add_argument("--before", type=non_negative_int, help="读此事件编号之前的一页；按返回的 more 继续向前")
    trace = add_leaf(subcommands, registry, "room trace",
                     "按消息编号追踪请求、执行、重试、失败唤醒、交回、插话和卡片位置 / Trace a message through room work and card layout",
                     True)
    trace.add_argument("--message", type=positive_int, required=True, help="要追踪的房间消息编号 / Room message ID to trace")
    trace.add_argument("--page", type=positive_int, default=1, help="按 next_page 续读 / Continue at next_page")
    trace.add_argument("--request", type=positive_int, help="手动成员的有效请求编号 / Active request ID for manual members")
    limits = add_leaf(subcommands, registry, "room limits", "查看上限；--check 检查并执行到限处理；--done 通知程序目标已完成", True)
    limits.add_argument("--check", action="store_true")
    limits.add_argument("--done", action="store_true", help="主持人宣告目标已完成：结束讨论，房间照常协作；须带 --conclusion")
    limits.add_argument("--conclusion", help="room conclusion 返回的 revision；--done 必填")
    limits.add_argument("--continue", dest="continue_reason", metavar="REASON",
                        help="与 --done 同用：讨论期间用户留下了收束后要做的事时，写明继续做什么（≤300 字）；讨论结束、房间空闲后再唤醒主持人一次")
    create = add_leaf(subcommands, registry, "room create", "创建话题；不自动启动讨论或监控")
    create.add_argument("--folder-id", help="直接在指定文件夹中创建；省略则未归类")
    add_topic(create, create=True)
    create.add_argument("--submission-id", type=submission_id,
                        help="新话题唯一编号；未知结果先查询，重试沿用编号和原始资料。省略时按命令与内容自动生成，同样内容重试得到同一编号")
    update = add_leaf(subcommands, registry, "room update", "维护话题；省略的字段保持不变", True)
    add_topic(update)


def message_commands(subcommands, registry):
    """Register bounded search, exact reads, and attributed message writes."""
    listing = add_leaf(subcommands, registry, "message list", "检索原文：每次最多 20 条且不超过约 8000 字符（含元数据），未列完时按 next_after 用 --after 续读；remaining 是本次之后还剩的匹配条数；值为空的字段不输出，message view 给完整字段；"
                    "过长的单条只给开头并标 text_complete=false，用 message view 编号 --offset 续读全文；"
                    "```visual 交互式可视化代码块折叠成一行并注明字符数，要看源码用 message view", True)
    paging = listing.add_mutually_exclusive_group()
    paging.add_argument("--page", type=positive_int, default=1)
    paging.add_argument("--after", type=non_negative_int, help="只读此消息编号之后的内容；按 next_after 续读")
    listing.add_argument("--query", help="关键词或消息编号")
    listing.add_argument("--since", help=attachment_text("起始日期或 ISO 时间（含）"))
    listing.add_argument("--until", help=attachment_text("结束日期（含当天）或 ISO 时间（不含）"))
    listing.add_argument("--has-attachment", action="store_true", help=attachment_text("只列带附件的消息"))
    listing.add_argument("--author", type=member_handle, help="只列该成员的消息（显示名或成员 ID）")
    listing.add_argument("--mention", type=participant)
    listing.add_argument("--kind", choices=KINDS, help="筛选观点、主持说明或协作消息")
    listing.add_argument("--submission-id", type=submission_id, help="按提交编号精确查询结果")
    listing.add_argument("--request", type=positive_int, help="手动成员：按自己的有效请求限制可读原文")
    view = add_leaf(subcommands, registry, "message view", "读取一条精确原文与来源", True)
    view.add_argument("id", type=positive_int, help="消息编号")
    view.add_argument("--request", type=positive_int, help="手动成员：按自己的有效请求限制可读原文")
    view.add_argument("--offset", type=non_negative_int, help="从正文第几个字符读起（Unicode 码点，从 0 起）；按上次返回的 next_offset 续读")
    view.add_argument("--limit", type=positive_int, help="本次最多读多少个字符；与 --offset 一起分段读长正文")
    view.add_argument("--version", help="续读时带上第一段返回的 text_sha256；正文已变则报 content_changed，须从头重读")
    group = add_leaf(subcommands, registry, "message group-plan", "房主读取全体请求、成员、顺序与 revision；安排全体前先读，提交时携带该 revision", True)
    group.add_argument("id", type=positive_int, help="全体请求的原消息编号")
    post = add_leaf(subcommands, registry, "message post",
                    "提交观点、主持说明或协作回答；成功只返回回执（编号、作者、关联、摘要、正文字数），不回显正文。"
                    "--body-file 可在两行 --- 之间写 summary: 摘要、dispatch_reason: 分工理由。"
                    " Draft headers accept summary and a private host dispatch_reason.", True)
    add_text(post, "body")
    proposal = post.add_mutually_exclusive_group()
    proposal.add_argument("--changes", action="store_true", help="提交镜像变更 / Propose the mirror changes")
    proposal.add_argument("--patch-file", help="提交草稿目录中的 Git 补丁 / Propose a Git patch from the drafts directory")
    post.add_argument("--root", type=int, help="提案目录序号 / Proposal root number")
    post.add_argument("--attachment", action="append", type=attachment_id, default=[],
                      help="已上传附件 ID；可重复指定，最多 10 个")
    add_text(post, "summary")
    post.add_argument("--kind", choices=("chat", "moderation"), default="chat")
    post.add_argument("--no-finding", action="store_true",
                      help="无声结束本次自动旁观 / Complete an automatic observation without posting")
    post.add_argument("--execution", type=positive_int, help="自由房间：本次执行编号；省略时用凭据绑定的执行。执行失效后不能改作普通发言；只被本机服务判失败、未被重试的执行仍收下回答")
    post.add_argument("--experience", help="派活依据的经验编号 / Host experience ID for this dispatch")
    post.add_argument("--to", type=member_handle, action="append", default=[],
                      help="自由房间：主持人点名派活，普通成员提出回应建议（须房主确认）；可重复")
    post.add_argument("--handoff", action="store_true",
                      help="旧参数，保留兼容：主持人派出的工作现在总会交回你")
    post.add_argument("--no-handoff", action="store_true",
                      help="自由房间主持人：只点名一位成员、它的回答已足以直接给用户时用；做完不交回你，失败仍交回")
    post.add_argument("--keep-working", action="store_true",
                      help="自由房间主持人：与 --to 同用，派活后不结束这一轮、接着自己工作（不等派出的成员）；这条回答收为派活卡，后续工作另起一张卡，"
                           "做完照常回答（沿用本次凭据），派出的工作结束时以通知交回你；不能与 --continue、--sequential、--next-review 同用")
    post.add_argument("--proactive", action="store_true",
                      help="自由房间成员：不是房间派来的任务、而是你的用户在你自己的窗口里要你发言时用（主持人也可在需要主动说明、派活或补交失效执行的结果时自行使用）；不关联执行或请求，有进行中的执行或讨论进行中不可用；主持人还可同时 --to 派活或 --continue，从这条消息起算新任务链")
    post.add_argument("--awaiting-user", action="store_true",
                      help="标记本条回答在等用户回复 / Mark the reply as waiting for the user")
    post.add_argument("--force", action="store_true",
                      help="自由房间主持人：与 --proactive 同用，这次发言与等着你的请求无关、又必须现在说时用：还有待处理的请求也照样发言，这些请求不关闭，之后仍会交给你；发言就是某条普通请求的回答时改用 --also-request 关闭它")
    post.add_argument("--continue", dest="continue_reason", metavar="REASON",
                      help="自由房间主持人：房间没有其他进行中的工作时再唤醒你一次，写明继续做什么（≤300 字）；算本链一轮，用户发新消息或你下次回答不带它即取消")
    post.add_argument("--sequential", action="store_true",
                      help="自由房间主持人：--to 点名的多位成员按点名顺序依次接力，走完一圈算一轮，最后一位做完交回你")
    post.add_argument("--loop", action="store_true",
                      help="与 --sequential 同用：交回成为检查点，用 sequence continue 开始下一圈，不继续即直接验收")
    post.add_argument("--checkpoint", type=member_handle, action="append", default=[], metavar="MEMBER",
                      help="与 --sequential 同用：该成员所在那一棒结束后交回你（检查点），你用 sequence continue 往下一棒走，直接回答即结束接力；可重复")
    post.add_argument("--repeat", type=repeat_gate, action="append", default=[], metavar="MEMBER=START",
                      help="与 --sequential 同用：MEMBER 所在那一棒结束后为循环检查点，sequence continue 从 START 所在那一棒再来一圈，加 --proceed 往下一棒走；START 不能早于前一个检查点；可重复")
    post.add_argument("--wait-user", type=user_gate, action="append", default=[], metavar="MEMBER[=START]",
                      help="与 --sequential 同用：MEMBER 所在那一棒结束后等用户回答问题，不交回你；MEMBER 用 question ask（contract=handoff）交候选并出题，"
                           "用户回答该问题后接着往下一棒走，写了 =START 则从 START 所在那一棒再来一圈（最后一棒之后须写 START），答案交给下一棒先读；普通聊天不推进；可重复")
    post.add_argument("--also-request", dest="also_requests", type=positive_int, action="append", default=[], metavar="REQUEST",
                      help="执行中又排队给你的普通请求（execution view 的 queued_requests）与本次任务相关、这条回答已一并交付时，用它同时关闭；与 --proactive 同用时，关闭这次主动发言已回答的、还没交给你的普通请求（编号见被拒时的提示或 room view 的 free.requests）；可重复")
    post.add_argument("--detach", type=member_handle, action="append", default=[], metavar="MEMBER",
                      help="自由房间主持人：点名一位在后台工作、不等它的成员：不交回你、不占住房间（用户发消息不排队），也不计入交回或下一棒的等待；可单独用，也可与 --to 同用；它失败时程序通知你；可重复")
    post.add_argument("--with", dest="to", type=member_handle, action=JoinPreviousStep, metavar="MEMBER",
                      help="与 --sequential 同用：点名一位成员，与紧挨在前的 --to（或 --with）同一棒、同时做；这一组全部结束才交下一棒，组里有人失败则接力停下交回你；可重复")
    post.add_argument("--need-rounds", type=positive_int, metavar="N",
                      help="自由房间主持人：与 --to 同用，声明本任务从这次派活起还需要的轮数（须带 --rounds-reason）；超过本链剩余轮数时任务链立即停下，请用户一键批准差额")
    post.add_argument("--rounds-reason", metavar="REASON", help="与 --need-rounds 同用：为什么需要这些轮（≤300 字），展示给用户")
    post.add_argument("--next-review", type=member_handle, help="主持派实现时声明下一位只读评审；先读 review roster，不可指定本批实现者")
    post.add_argument("--review-scope", help="本批预授权评审范围，1–2000 字")
    post.add_argument("--review-roster", help="先读取 review roster 取得的 revision；状态变化须重读")
    post.add_argument("--request", type=positive_int, action="append", default=[],
                      help="自由房间手动接入成员：本次回答完成的请求编号，可重复；不能与 --execution 同用")
    post.add_argument("--reply-to", type=positive_int, help="被引用的原文编号")
    post.add_argument("--submission-id", type=submission_id,
                      help="每次新提交的唯一编号；重试必须沿用同编号和正文。省略时按房间、身份、关联与内容自动生成，同一份草稿重试得到同一编号")
    fold_host_options(post)


def attachment_commands(subcommands, registry):
    """Expose explicit upload, bounded discovery, and binary downloads."""
    listing = add_leaf(subcommands, registry, "attachment list", "分页读取已发送附件；按提交编号核对上传", True)
    listing.add_argument("--page", type=positive_int, default=1)
    listing.add_argument("--message", type=positive_int, help="只读指定消息的附件")
    listing.add_argument("--name", help=attachment_text("按文件名筛选，可用部分名称"))
    listing.add_argument("--submission-id", type=submission_id, help="核对一次上传，包含尚未发送的文件")
    view = add_leaf(subcommands, registry, "attachment view", "读取文件名、类型、大小与下载地址", True)
    view.add_argument("id", type=attachment_id)
    upload = add_leaf(subcommands, registry, "attachment upload", "上传原文件；之后用 message post --attachment 关联消息", True)
    upload.add_argument("--file", required=True, help="本地原文件路径；大小遵循站点设置")
    upload.add_argument("--submission-id", type=submission_id, help="上传唯一编号；省略时按命令与内容自动生成，同样内容重试得到同一编号")
    download = add_leaf(subcommands, registry, "attachment download", attachment_text("下载附件，已下载的文件直接复用"), True)
    download.add_argument("id", type=attachment_id)
    download.add_argument("--dest", help=attachment_text("可选保存路径，父目录须已存在；默认保存至本次任务暂存目录，无任务时使用附件缓存"))


def turn_commands(subcommands, registry):
    """Read and control discussion plans through their dedicated operations."""
    descriptions = {"list": "分页读取安排历史",
                    "view": "读取一个安排",
                    "roster": "申请最新专家状态（在场专家、本轮待发言者与 revision）；整轮安排前必做",
                    "order": "读取发言顺序（已发言、正在发言、待发言与 revision）；调整顺序前必做",
                    "reorder": "房主调整尚未发言者的顺序（须带 turn order 的 --revision）；已发言与正在发言者不动",
                    "create": "安排一位专家，或用 --plan-file 一次安排整轮（须带最新 --roster）",
                    "continue": "处理用户操作或打断后，按原排队继续下一位",
                    "ask": "先读 turn roster，再将其中一条主持追问转为普通提问；不改变讨论队列",
                    "cancel": "取消指定未完成安排"}
    for action, description in descriptions.items():
        parser = add_leaf(subcommands, registry, f"turn {action}", description, True)
        if action == "list":
            parser.add_argument("--page", type=positive_int, default=1)
            parser.add_argument("--submission-id", type=submission_id, help="按安排提交编号精确查询结果")
        elif action not in ("create", "continue", "ask", "roster", "order", "reorder"):
            parser.add_argument("id", type=positive_int, help="安排编号")
        if action == "create":
            parser.add_argument("--expert", type=member_handle, help="单个安排的专家；与 --plan-file 二选一")
            add_text(parser, "question")
            parser.add_argument("--plan-file", help='整轮安排 JSON 数组 [{"expert":"Claude","question":"…"}]，按顺序接力；- 从标准输入读取')
            parser.add_argument("--roster", required=True, help="turn roster 返回的 revision；任何新安排前必读，专家状态变化后需重新获取")
            parser.add_argument("--submission-id", type=submission_id,
                                help="新安排唯一编号；重试沿用同编号和内容。省略时按命令与内容自动生成，同样内容重试得到同一编号")
        if action == "reorder":
            parser.add_argument("--revision", required=True, help="turn order 返回的 revision；顺序变化后需重新获取")
            parser.add_argument("--member", action="append", type=member_handle, required=True,
                                help="按新顺序重复指定，须恰好包含 turn order 中 movable 的全部成员")
        if action == "ask":
            parser.add_argument("--request", type=positive_int, required=True, help="turn roster 中 host_requests 的请求编号")
            parser.add_argument("--expert", type=member_handle, required=True, help="在场且已注册的目标成员，含已发言者和主持人")
            parser.add_argument("--submission-id", type=submission_id, help="转交唯一编号；重试沿用原编号与内容。省略时按命令与内容自动生成，同样内容重试得到同一编号")
        if action in ("continue", "ask"):
            parser.add_argument("--roster", required=True, help="turn roster 返回的 revision；状态变化后须重新读取")


def state_commands(subcommands, registry):
    """Register separately requested host summaries with explicit cutoffs."""
    view = add_leaf(subcommands, registry, "state view", "读取主持摘要及材料截止编号", True)
    view.add_argument("--request", type=positive_int, help="手动成员：按自己的有效请求限制可读原文")
    parser = add_leaf(subcommands, registry, "state set", "保存主持摘要；不自动推定已读范围", True)
    add_text(parser, "body", required=True)
    add_text(parser, "brief")
    parser.add_argument("--until", type=int, required=True, help="实际已读的材料截止编号，可为 0")
    decision = add_leaf(subcommands, registry, "state decision", "按编号读取本房间一条智能调度判断、完整输入及选项；先读问题原文，再自行判断", True)
    decision.add_argument("id", type=positive_int, help="任务 scheduler_suggestions 给出的决策记录编号")


def run_commands(subcommands, registry):
    """Expose discussion-session lifecycle controls independently of the resident service."""
    for action in ("view", "start", "pause", "resume", "stop"):
        parser = add_leaf(subcommands, registry, f"run {action}", "查看或显式控制讨论会话", True)
        if action not in ("view", "start"):
            parser.add_argument("--revision", required=True, help="run view 返回的 revision；状态变化后须重新读取")
        if action == "start":
            parser.add_argument("--revision", help="run view 返回的 revision（房主开启时用）")
            parser.add_argument("--request", type=positive_int,
                                help="主持人用：用户 /discuss 命令生成的 discuss_start 请求编号；只补全 --goal，上限用房间默认值")
            add_text(parser, "goal")
            for name in ("max-rounds", "max-minutes"):
                parser.add_argument(f"--{name}", type=non_negative_int, default=argparse.SUPPRESS)
            # Accepted so older scripts keep working; one execution has no time limit any more.
            parser.add_argument("--execution-minutes", type=non_negative_int, default=argparse.SUPPRESS, help=argparse.SUPPRESS)
            parser.add_argument("--submission-id", type=submission_id,
                                help="可选启动提交编号；重试须沿用编号和原请求")


def goal_commands(subcommands, registry):
    """Goal mode: read it, let the host fill in or end it, and let the owner control it."""
    add_leaf(subcommands, registry, "goal view", "读取 Goal 的目标、状态、续跑次数、用时、是否空闲与 revision；完成、卡住与续跑须先读", True)
    start = add_leaf(subcommands, registry, "goal start",
                     "主持人凭用户 /goal 命令生成的 goal_start 请求补全目标并开启（--request）；房主可带 --revision 直接开启", True)
    start.add_argument("--request", type=positive_int, help="任务 requests 中 purpose 为 goal_start 的请求编号（主持人用）")
    start.add_argument("--revision", help="goal view 返回的 revision（房主直接开启时用）")
    add_text(start, "objective")
    for action, help_text in (("done", "主持人对照实际状态核验后宣告 Goal 完成；先 goal view 取 revision"),
                              ("block", "同一阻碍连续 3 次续跑仍未解决时，主持人宣告 Goal 卡住并写明阻碍；先 goal view 取 revision")):
        parser = add_leaf(subcommands, registry, f"goal {action}", help_text, True)
        parser.add_argument("--revision", required=True, help="goal view 返回的 revision；状态变化后须重新读取")
        add_text(parser, "note")
    state = add_leaf(subcommands, registry, "goal state",
                     "主持人可选声明 Goal 当前状态：doing 推进中（空闲即唤醒）、waiting 等待后台工作、pending 待用户确认；"
                     "后两种不在空闲时唤醒，到时限兜底唤醒一次；先 goal view 取 revision", True)
    state.add_argument("--state", required=True, choices=("doing", "waiting", "pending"), help="要声明的状态")
    state.add_argument("--revision", required=True, help="goal view 返回的 revision；状态变化后须重新读取")
    state.add_argument("--minutes", type=positive_int, default=argparse.SUPPRESS,
                       help="waiting / pending 的兜底时限（分钟），默认 waiting 30、pending 60")
    add_text(state, "note")
    for action in ("pause", "resume", "clear"):
        add_leaf(subcommands, registry, f"goal {action}", "房主暂停、恢复或结束 Goal", True)
    update = add_leaf(subcommands, registry, "goal update", "房主修改 Goal 的目标或预算（0 表示不限）", True)
    add_text(update, "objective")
    for parser in (start, update):
        for name in ("max-continues", "max-minutes"):
            parser.add_argument(f"--{name}", type=non_negative_int, default=argparse.SUPPRESS, help="房主可选预算，0 表示不限")
        parser.add_argument("--idle-seconds", type=positive_int, default=argparse.SUPPRESS,
                            help="房主可选：房间空闲多少秒后唤醒主持人（30–1800，默认 120）")


def mode_commands(subcommands, registry):
    """Whichever mode (goal or discussion) is open: read it, and let the host declare it complete."""
    add_leaf(subcommands, registry, "mode view", "读取房间当前的模式（goal / discussion / 无）、状态和宣告完成所需的 revision", True)
    done = add_leaf(subcommands, registry, "mode done",
                    "主持人对照实际结果核验后宣告当前模式完成：Goal 结束为完成，讨论收束；先 mode view 取 revision", True)
    done.add_argument("--revision", required=True, help="mode view 返回的 revision；状态变化后须重新读取")
    add_text(done, "note")


def execution_commands(subcommands, registry):
    """Read an execution or report its failure through its durable identifier."""
    descriptions = {"view": "读取执行或报告本次执行失败",
                    "status": "我现在什么状态：本次执行是否有效、要回应的请求与原题、读取范围、已读游标、本人交付是否已落库；"
                              "是 execution view 的精简投影，不另设事实源",
                    "fail": "读取执行或报告本次执行失败",
                    "proposal": "读取执行的变更提案 / Read the execution's change proposal"}
    for action in ("view", "status", "fail", "proposal"):
        parser = add_leaf(subcommands, registry, f"execution {action}", descriptions[action], True)
        parser.add_argument("id", type=positive_int, nargs="?", help="执行编号；省略时用凭据绑定的执行")
        if action == "fail":
            parser.add_argument("--reason", required=True)
        elif action == "proposal":
            parser.add_argument("--diff", action="store_true")
            parser.add_argument("--path")


def member_commands(subcommands, registry):
    """Let a manual member announce itself; the CLI attaches the hosting session on its own."""
    add_leaf(subcommands, registry, "member register", "手动接入成员用自己的凭据向房间注册；会话 ID 由本程序自动附带，无需填写", True)
    capability = add_leaf(subcommands, registry, "member review-capability", "房主读取一个成员的能力事实和 revision；本机服务提交前先读", True)
    capability.add_argument("id", type=positive_int)


def review_commands(subcommands, registry):
    """Inspect the local service's read-only reviewer facts."""
    add_leaf(subcommands, registry, "review roster", "房主或主持人读取可核验的只读评审候选；此读取不派发任务", True)
    ready = add_leaf(subcommands, registry, "review ready", "先读取本批完整交付、评审资格、额度与 revision", True)
    ready.add_argument("--batch", type=positive_int, required=True)
    advance = add_leaf(subcommands, registry, "review advance", "先读 review ready，再带 revision 只推进既定评审并处理对应交接", True)
    advance.add_argument("--batch", type=positive_int, required=True)
    advance.add_argument("--revision", required=True)
    advance.add_argument("--submission-id", type=submission_id, help="推进唯一编号；省略时按命令与内容自动生成，同样内容重试得到同一编号")


def sequence_commands(subcommands, registry):
    """Read a host's one-after-another relay and run a loop's next pass from its checkpoint."""
    view = add_leaf(subcommands, registry, "sequence view", "读取依次接力的顺序、当前圈与本圈各棒原文（房主、主持人与成员均可读）；此读取不派发任务", True)
    view.add_argument("id", type=positive_int, help="依次接力编号（任务文件 requests[].sequence.id）")
    advance = add_leaf(subcommands, registry, "sequence continue", "主持人在检查点让接力继续：循环检查点再来一圈（加 --proceed 往下一棒），普通检查点往下一棒；只结束这条检查点交接，不继续则直接回答即结束接力", True)
    advance.add_argument("--request", type=positive_int, required=True, help="检查点交接请求编号（purpose=handoff 且 sequence.phase 为 checkpoint 或 gate）")
    advance.add_argument("--proceed", action="store_true", help="循环检查点不再来一圈，往下一棒走；最后一棒之后没有下一棒")
    add_text(advance, "note")
    advance.description += "；--note 或 --note-file 给下一棒的说明（要改什么、豁免哪条卡片规定），下一棒先读它，上一棒回答仍在 sequence.answer_id"


def question_commands(subcommands, registry):
    """Questions to the owner: list or read first, then ask, answer, recommend, decide or cancel with the version read."""
    listing = add_leaf(subcommands, registry, "question list", "读取房间待答问题（按呈现顺序，current 为当前答题卡）；成员另得自己最近一次提问 last_ask", True)
    listing.add_argument("--all", action="store_true", help="含已回答、取消、过期的问题")
    listing.add_argument("--submission-id", type=submission_id, help="按提问提交编号查找；结果不明时用它确认是否已建成")
    view = add_leaf(subcommands, registry, "question view", "读取一个问题的题目、选项、状态、version 与历史；作答、推荐、决定、取消前先读", True)
    view.add_argument("id", type=positive_int, help="问题编号")
    ask = add_leaf(subcommands, registry, "question ask",
                   "向用户提问：一次提交保存问题组与说明消息。contract=handoff（blocking=true）时说明消息即本次请求的交付并结束执行，任务等用户回答；"
                   "contract=supplement（blocking=false）只补充说明，执行继续、照常回答。身份、执行编号与提交编号由凭据和内容补齐", True)
    ask.add_argument("--file", required=True, help='UTF-8 JSON 草稿：{"contract","blocking","explanation","questions":[{"id","question","header?","detail?","options":[{"label","description?","recommended?","id?","anchor?"}],"multiSelect?","free_text?"}],"refs?","gate?":{"sequence_id","revision"}}；推荐项放首位或标签末尾写 (Recommended)；- 从标准输入读取')
    ask.add_argument("--submission-id", type=submission_id, help="提问唯一编号；省略时按内容生成，同一草稿重试得到同一问题")
    answer = add_leaf(subcommands, registry, "question answer", "房主作答：先 question view 取 version；也可请主持人推荐或交给主持人决定", True)
    reply = add_leaf(subcommands, registry, "question recommend", "主持人给出推荐：问题升为新版本、仍等用户确认；先 question view 取 version", True)
    decide = add_leaf(subcommands, registry, "question decide", "主持人对用户交托的问题作出决定，视为该问题的回答；先 question view 取 version", True)
    cancel = add_leaf(subcommands, registry, "question cancel", "房主或提问者取消待答问题；绑定接力检查点的问题取消后接力停止", True)
    for parser in (answer, reply, decide, cancel):
        parser.add_argument("id", type=positive_int, help="问题编号")
        parser.add_argument("--version", type=positive_int, required=True, help="question view 返回的 version；问题更新后须重新读取")
    for parser in (answer, reply, decide):
        parser.add_argument("--choice", action="append", default=[], metavar="ITEM=OPTION",
                            help="题目 id=选项 id（或选项标签）；多选题重复给出；可重复")
        add_text(parser, "text", required=parser is not answer)
        parser.add_argument("--submission-id", type=submission_id, help="唯一编号；省略时按内容生成，同样内容重试得到同一结果")
    answer.add_argument("--custom", action="append", default=[], metavar="ITEM=TEXT",
                        help="某道题的自由回答（单选题与 --choice 二选一）；可重复")
    answer.add_argument("--action", dest="answer_action", choices=("answer", "other", "recommend", "delegate"), default="answer",
                        help="answer 选项作答；other 其他或修改意见；recommend 请主持人先讨论并给推荐；delegate 交给主持人决定")


def build_parser(prog="discuss"):
    """Build help and schema from the same command definitions."""
    parser = Parser(prog=prog, description="AI CoDiscuss CLI：通过 HTTP 操作现有讨论网站。",
                    allow_abbrev=False, epilog="站点、房间、操作者与执行编号省略时取自凭据文件；提交编号省略时按内容生成；不保存当前房间；只在连接被拒绝时于 10 秒内自动重试，其他写入失败不重试。")
    add_common(parser)
    parser.add_argument("--version", action="version", version=f"{prog} {VERSION}")
    subcommands = parser.add_subparsers(dest="resource", required=True)
    registry = {}
    for name, register in (("room", room_commands), ("message", message_commands),
                           ("attachment", attachment_commands),
                           ("turn", turn_commands), ("state", state_commands),
                           ("run", run_commands), ("goal", goal_commands), ("mode", mode_commands), ("execution", execution_commands), ("member", member_commands), ("review", review_commands),
                           ("sequence", sequence_commands), ("question", question_commands)):
        group = subcommands.add_parser(name, help=f"{name} 操作", allow_abbrev=False)
        add_common(group)
        register(group.add_subparsers(dest="action", required=True), registry)
    search_help = json.loads(os.getenv("CODISCUSS_SEARCH_HELP", "{}"))
    search = add_leaf(subcommands, registry, "search", search_help.get("command", "搜索房间消息、执行进展和附件名"))
    search.add_argument("keyword", help=search_help.get("keyword", "关键词或正则表达式"))
    search.add_argument("--room", dest="search_room", type=room_id,
                        help=search_help.get("room", "仅搜索此房间；省略时搜索全部房间（含已存档）"))
    search.add_argument("--case", action="store_true", help=search_help.get("case", "区分大小写"))
    search.add_argument("--word", action="store_true", help=search_help.get("word", "全字匹配"))
    search.add_argument("--regex", action="store_true", help=search_help.get("regex", "使用正则表达式"))
    search.add_argument("--order", choices=("relevance", "recent"), default="relevance",
                        help=search_help.get("order", "全部房间搜索的排序：relevance 按相关度（标题命中、命中数），recent 按最近发言"))
    add_leaf(subcommands, registry, "health", "检查目标站点的 HTTP 健康接口")
    api = add_leaf(subcommands, registry, "api", "直接调用本站 /api 或 /r；请求体原样传送")
    api.add_argument("path", help="本站路径，可含查询参数；禁止完整 URL")
    api.add_argument("--method", choices=("GET", "POST"), default="GET")
    api.add_argument("--input", help="POST JSON 对象文件；- 从标准输入读取")
    schema = add_leaf(subcommands, registry, "schema", "离线列出命令或指定命令的参数约定")
    schema.add_argument("command", nargs="*", help="例如 message post；为空时列出全部命令")
    return parser, registry


def read_input(path):
    """Read UTF-8 content, accepting a BOM and at most one stdin consumer."""
    if path == "-":
        if sys.stdin.isatty():
            raise CliError("--*-file - / --input - 需要通过管道提供标准输入")
        return sys.stdin.read().lstrip("\ufeff")
    try:
        return Path(path).read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError) as error:
        raise CliError(f"无法读取 UTF-8 文件 {path}: {error}") from error


def read_object(path):
    """Require a JSON object rather than silently accepting arrays or scalars."""
    try:
        value = json.loads(read_input(path))
    except ValueError as error:
        raise CliError(f"无效 JSON: {error}") from error
    if not isinstance(value, dict):
        raise CliError("JSON 文件必须包含对象")
    return value


BOUND_ACCESS_ERROR = ("本次运行已收窄，只能使用本次任务绑定的凭据（DISCUSS_ACCESS_FILE），不能改用其他凭据文件、空凭据或 DISCUSS_ACCESS / "
                         "This run is restricted to the credential bound to its task (DISCUSS_ACCESS_FILE); another file, an empty credential or DISCUSS_ACCESS is refused")


def valid_bound_identity(access):
    """Return whether a bound credential carries a usable local token or external record."""
    if access.get("transport") == "external":
        record = access.get("record")
        return isinstance(record, str) and bool(record.strip())
    token = access.get("token")
    return isinstance(token, str) and bool(token)


def bound_access_path(args):
    """Resolve the process credential and refuse a different explicit credential."""
    bound = os.getenv("DISCUSS_ACCESS_FILE", "").strip()
    if not bound:
        return None
    explicit = getattr(args, "access_file", None)
    try:
        if bound == "-" or explicit == "-":
            raise CliError(BOUND_ACCESS_ERROR, 2)
        path = Path(bound).resolve()
        if explicit and Path(explicit).resolve() != path:
            raise CliError(BOUND_ACCESS_ERROR, 2)
    except (OSError, RuntimeError, ValueError) as error:
        raise CliError(BOUND_ACCESS_ERROR, 2) from error
    return path


def read_bound_access(bound):
    """Read and validate the process-bound credential, ignoring any ambient DISCUSS_ACCESS."""
    access = read_object(bound)
    if not valid_bound_identity(access):
        raise CliError(BOUND_ACCESS_ERROR, 2)
    return access


def load_access(args):
    """Use the bound credential where present, otherwise accept the manual file or inline credentials."""
    bound = bound_access_path(args)
    if bound:
        return read_bound_access(bound)
    path = getattr(args, "access_file", None)
    if path:
        return read_object(path)
    text = os.getenv("DISCUSS_ACCESS", "").strip()
    if not text:
        return {}
    try:
        value = json.loads(text)
    except ValueError as error:
        raise CliError(f"DISCUSS_ACCESS 不是有效 JSON: {error}") from error
    if not isinstance(value, dict):
        raise CliError("DISCUSS_ACCESS 必须是 JSON 对象")
    return value


def text_field(args, field):
    """Read one literal or file-backed field without altering its content."""
    values = vars(args)
    path = values.get(f"{field}_file")
    return read_input(path) if path is not None else values.get(field)


def split_message_header(text):
    """Read single-line draft fields in either order, leaving ordinary Markdown intact."""
    lines = text.splitlines(keepends=True)
    if len(lines) < 2 or lines[0].strip() != "---" or not lines[1].startswith(("summary:", "dispatch_reason:")):
        return {}, text
    end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), len(lines))
    fields = {}
    for line in lines[1:end]:
        key, colon, value = line.partition(":")
        if not colon or key not in ("summary", "dispatch_reason") or key in fields:
            break
        fields[key] = value.strip()
    else:
        if fields and end < len(lines):
            return fields, "".join(lines[end + 1:]).lstrip("\r\n")
    if any(line.startswith("dispatch_reason:") for line in lines[1:end]):
        raise CliError("分工理由草稿头只接受单行、不重复的字段，并以 --- 结束 / Use one line per draft field and close with ---")
    return {}, text


def message_text_and_fields(args):
    """Read the visible message and its optional draft fields."""
    body = text_field(args, "body") or ""
    if getattr(args, "body_file", None) is None and len(body.strip()) > MAX_INLINE_BODY_LENGTH:
        raise CliError(f"--body 只用于不超过 {MAX_INLINE_BODY_LENGTH} 字的短答；较长的回答写成 Markdown 草稿"
                       "（分段、标题或列表），用 --body-file 草稿 提交")
    fields, body = split_message_header(body) if getattr(args, "body_file", None) is not None else ({}, body)
    summary = text_field(args, "summary")
    if summary is not None:
        if "summary" in fields:
            raise CliError("正文文件头已带 summary，不能再用 --summary / --summary-file")
        fields["summary"] = summary
    return body, fields


def require_actor(args):
    """Use the declared operator, or the member a task credential is bound to."""
    actor = getattr(args, "actor", None) or load_access(args).get("member")
    if not actor:
        raise CliError("写入须用 --as 指定操作者，或使用绑定成员的凭据；该字段声明操作者，不提供身份认证")
    return actor


def bound_execution(args):
    """Return the execution a task credential is bound to, if any."""
    value = load_access(args).get("execution_id")
    if value is None:
        return None
    try:
        return positive_int(str(value))
    except argparse.ArgumentTypeError as error:
        raise CliError("凭据文件中的 execution_id 无效") from error


def bind_room(args):
    """Fill an omitted room from the credential; a credential for another room is still rejected before sending."""
    # `execution view 1885`: a lone short number is the execution, not a room (room IDs are 12 characters).
    if (getattr(args, "resource", None) == "execution" and getattr(args, "id", None) is None
            and args.room and args.room.isdigit() and len(args.room) < ROOM_ID_LENGTH):
        args.id, args.room = int(args.room), None
    if hasattr(args, "room") and args.room is None:
        args.room = load_access(args).get("room") or None
        if not args.room:
            raise CliError("请指定房间 ID，或使用绑定了房间的凭据（--access-file / DISCUSS_ACCESS_FILE / DISCUSS_ACCESS）")


def topic_payload(args):
    """Collect only supplied topic fields; expert configuration is a full map."""
    payload = {}
    limits = {key: getattr(args, key) for key in ("max_rounds", "max_minutes", "execution_minutes") if hasattr(args, key)}
    if limits:
        payload["limits"] = limits
    for field in ("title", "goal", "user_request", "background", "boundaries", "focus"):
        value = text_field(args, field)
        if value is not None:
            payload[field] = value
    if hasattr(args, "host"):
        payload["host"] = args.host
    if hasattr(args, "experts_file"):
        experts = read_object(args.experts_file)
        if any(not INSTANCE_PATTERN.fullmatch(name) or mode != "cli" for name, mode in experts.items()):
            raise CliError("专家映射的名称必须是有效 AI，模式必须是 cli")
        payload["experts"] = experts
    return payload


def read_context_params(args):
    """Select an explicit manual request or the execution bound to this access file."""
    request_id = getattr(args, "request", None)
    access = load_access(args)
    if access.get("room") and args.room != access["room"]:
        # A bound execution is only valid in its own room. An explicit request must not silently become an unscoped read.
        if request_id is not None:
            raise CliError("--request 须属于凭据绑定的房间 / --request requires the room bound to the credential")
        return {}
    execution_value = access.get("execution_id")
    if request_id is not None and execution_value is not None:
        raise CliError("读取时 --request 不能与凭据文件中的 execution_id 同用")
    if request_id is not None:
        return {"request_id": request_id}
    if execution_value is None:
        return {}
    try:
        execution_id = positive_int(str(execution_value))
    except argparse.ArgumentTypeError as error:
        raise CliError("凭据文件中的 execution_id 无效") from error
    return {"execution_id": execution_id}


def read_host_strategy_preset(preset):
    """Read the shared runner preset without duplicating its text."""
    module = Path(__file__).resolve().with_name("expert_prompts.mjs").as_uri()
    code = ("const {BUILTIN_HOST_STRATEGIES} = await import(process.argv[1]);"
            "process.stdout.write(BUILTIN_HOST_STRATEGIES.find(item => item.id === process.argv[2]).text);")
    try:
        return subprocess.run(["node", "--input-type=module", "-e", code, module, preset],
                              check=True, capture_output=True, encoding="utf-8").stdout
    except (OSError, subprocess.SubprocessError) as error:
        raise CliError("Cannot load the built-in host strategy / 无法读取内置主持策略") from error


def plan_host_strategy(args, base):
    """Read or save a single room strategy."""
    if args.clear:
        text = ""
    elif args.preset:
        text = read_host_strategy_preset(args.preset)
    elif args.body_file is not None:
        text = text_field(args, "body")
    elif args.text is not None:
        text = args.text
    else:
        return RequestPlan(base, view="overview", params=read_context_params(args))
    return RequestPlan(base + "/host-strategy", "POST", {"host_strategy": text})


def plan_room(args):
    """Translate room operations to one existing HTTP endpoint."""
    if args.action == "dispatches":
        params = {"after": args.after, "view": args.view}
        if args.dispatch_room:
            params["room"] = args.dispatch_room
        return RequestPlan("/api/dispatches", params=params)
    if args.action == "dispatch-reason":
        field, identifier = ("message_id", args.message) if args.message else ("execution_id", args.execution)
        return RequestPlan(f"/api/rooms/{args.room}/dispatches/reason", "POST", {field: identifier, "reason": args.reason})
    if args.action == "dispatch-rate":
        payload = {"rating": None if args.rating == "clear" else args.rating,
                   "should_be": args.should_be, "note": args.note}
        return RequestPlan(f"/api/rooms/{args.room}/dispatch-feedback/{args.id}", "POST", payload)
    if args.action == "list":
        params = {"submission_id": args.submission_id} if args.submission_id else None
        return RequestPlan("/api/rooms", view="room_list", params=params, title_query=args.query)
    if args.action == "create":
        payload = topic_payload(args)
        payload.setdefault("host", require_actor(args))
        payload["submission_id"] = args.submission_id
        if args.folder_id is not None:
            payload["folder_id"] = args.folder_id
        return RequestPlan("/api/rooms", "POST", payload, "overview")
    base = f"/api/rooms/{args.room}"
    if args.action == "observer":
        if args.member or args.clear:
            return RequestPlan(base + "/observer", "POST", {"member": args.member, "revision": args.revision})
        return RequestPlan(base + "/observer")
    if args.action == "host-strategy":
        return plan_host_strategy(args, base)
    if args.action == "read":
        return RequestPlan(base + "/owner-read", "POST", {"message_id": args.message, "unread": args.unread,
                           "dismiss_failure": args.dismiss_failure})
    if args.action == "limits":
        if args.done:
            return RequestPlan(base + "/limits", "POST", {"actor": require_actor(args), "action": "done",
                                                          **({"conclusion": args.conclusion} if args.conclusion else {}),
                                                          **({"continue": args.continue_reason} if args.continue_reason else {})}, "overview")
        return RequestPlan(base + "/limits", "POST", {"actor": require_actor(args), "action": "check"}, "overview") if args.check else RequestPlan(base + "/limits")
    if args.action == "update":
        payload = topic_payload(args)
        if not payload:
            raise CliError("room update 至少需要一个话题字段")
        payload["actor"] = require_actor(args)
        return RequestPlan(base + "/topic", "POST", payload, "overview")
    if args.action == "conclusion":
        return RequestPlan(base + "/conclusion")
    if args.action == "protocol":
        return RequestPlan(f"/r/{args.room}/protocol")
    if args.action == "events":
        params = {"after": args.after, "before": args.before}
        return RequestPlan(base + "/events", params={key: value for key, value in params.items() if value})
    if args.action == "trace":
        return RequestPlan(base + "/trace",
                           params={"message_id": args.message, "page": args.page, **read_context_params(args)})
    return RequestPlan(base, view="brief" if args.action == "brief" else "overview", params=read_context_params(args))


def plan_message(args):
    """Preserve operator, original author, message role, and replay identifier."""
    base = f"/api/rooms/{args.room}/messages"
    if args.action == "group-plan":
        return RequestPlan(f"/api/rooms/{args.room}/recommendations/{args.id}")
    if args.action == "view":
        part = {"offset": args.offset, "limit": args.limit, "version": args.version}
        return RequestPlan(f"{base}/{args.id}", params={**read_context_params(args), **{key: value for key, value in part.items() if value is not None}},
                           view="message")
    if args.action == "list":
        params = {"page": args.page, "q": args.query, "author": args.author, "mention": args.mention,
                  "after": args.after, "kind": args.kind, "submission_id": args.submission_id,
                  "since": args.since, "until": args.until, "has_attachment": "1" if args.has_attachment else None,
                  "max_output_chars": LIST_OUTPUT_CHARS, "fold_visuals": "1", **read_context_params(args)}
        return RequestPlan(base, params={key: value for key, value in params.items() if value is not None}, view="message_list")
    actor = require_actor(args)
    if args.proactive and (args.execution or args.request or args.kind != "chat"):
        raise CliError("--proactive 只用于 chat 消息，不能与 --execution / --request 同用")
    if not args.execution and not args.request and not args.proactive:
        args.execution = bound_execution(args)
    if args.no_finding:
        if not args.execution or any((args.request, args.to, args.detach, args.proactive, args.attachment,
                                      getattr(args, "body", None), getattr(args, "body_file", None), args.changes, args.patch_file)):
            raise CliError("--no-finding 须绑定自动旁观执行，不带正文或派活 / "
                           "--no-finding requires an automatic observer execution without a message or dispatch")
        return RequestPlan(base, "POST", {"no_finding": True, "execution_id": args.execution, "author": actor})
    if (args.to or args.handoff) and args.kind != "chat":
        raise CliError("--to / --handoff 仅用于 chat 消息")
    if args.kind == "moderation" and not (args.execution or args.request):
        raise CliError("主持说明须关联本次 --execution 或有效 --request")
    if args.execution and args.request:
        raise CliError("--execution 用于接入程序交付的执行，--request 用于手动接入成员，二者不能同用")
    text, fields = message_text_and_fields(args)
    payload = {"author": actor, "submitted_by": actor, "source": "cli",
               "kind": args.kind, "text": text, "submission_id": args.submission_id}
    if len(args.attachment) > MAX_MESSAGE_ATTACHMENTS or len(set(args.attachment)) != len(args.attachment):
        raise CliError("每条消息最多 10 个附件，不能重复")
    if args.attachment:
        payload["attachment_ids"] = args.attachment
    if (not payload["text"].strip() and not args.attachment) or len(payload["text"].strip()) > MAX_TEXT_LENGTH:
        raise CliError(f"发言需包含正文或附件，正文最多 {MAX_TEXT_LENGTH} 个 Unicode 字符；不会自动截断或分段")
    if len(fields.get("summary", "").strip()) > MAX_SUMMARY_LENGTH:
        raise CliError(f"回答摘要最多 {MAX_SUMMARY_LENGTH} 个 Unicode 字符；不会自动截断")
    if len(fields.get("dispatch_reason", "")) > MAX_SUMMARY_LENGTH:
        raise CliError(f"分工理由最多 {MAX_SUMMARY_LENGTH} 个 Unicode 字符 / Dispatch reason exceeds {MAX_SUMMARY_LENGTH} characters")
    payload.update(fields)
    if args.execution:
        payload["execution_id"] = args.execution
    if args.request:
        payload["request_ids"] = list(dict.fromkeys(args.request))
    if args.experience:
        payload["experience_id"] = args.experience
    if args.to:
        payload["to"] = list(dict.fromkeys(args.to))
    if args.handoff:
        payload["handoff"] = True
    if args.continue_reason is not None:
        payload["continue"] = args.continue_reason
    if args.force and not args.proactive:
        raise CliError("--force 只与 --proactive 同用")
    if args.proactive:
        payload["proactive"] = True
    if args.force:
        payload["force"] = True
    if args.no_handoff:
        payload["no_handoff"] = True
    if args.awaiting_user:
        payload["awaiting_user"] = True
    if args.keep_working:
        if not args.to:
            raise CliError("--keep-working 须与 --to 一起使用")
        payload["keep_working"] = True
    if args.need_rounds is not None or args.rounds_reason is not None:
        payload["need_rounds"] = args.need_rounds
        payload["rounds_reason"] = args.rounds_reason
    if args.loop and not args.sequential:
        raise CliError("--loop 须与 --sequential 一起使用")
    if args.detach:
        payload["detach"] = args.detach
    if getattr(args, "also_requests", None):
        payload["also_request_ids"] = args.also_requests
    joined = getattr(args, "joined_steps", [])
    if joined and not args.sequential:
        raise CliError("--with 须与 --sequential 一起使用")
    if args.sequential:
        if len(args.to) < 2:
            raise CliError("--sequential 须用 --to 按顺序点名至少两位成员")
        payload["sequential"] = True
        if joined:
            payload["parallel"] = parallel_groups(args.to, joined)
    if args.loop:
        payload["loop"] = True
    gates = [{"after": name} for name in args.checkpoint] + args.repeat + args.wait_user
    if gates:
        if not args.sequential:
            raise CliError("--checkpoint、--repeat 与 --wait-user 须与 --sequential 一起使用")
        payload["gates"] = gates
    for field in ("next_review", "review_scope", "review_roster"):
        if getattr(args, field, None) is not None:
            payload[field] = getattr(args, field)
    if args.reply_to:
        payload["reply_to"] = args.reply_to
    # A hosting Claude Code or Codex session exposes its own ID; the room records it so the local service can take the member over.
    for variable, client in SESSION_VARIABLES:
        session_id = os.getenv(variable, "").strip()
        if session_id:
            payload["session_id"] = session_id
            payload["session_client"] = client
            break
    return RequestPlan(base, "POST", payload, "message_receipt")


def attachment_text(template, **params):
    """Format attachment limits in the CLI language using the site's translations."""
    language = os.environ.get("CODISCUSS_LANG") or locale.getlocale()[0] or "en"
    if not language.lower().startswith(("zh", "chinese")):
        dictionary = Path(__file__).resolve().parents[1] / "frontend/locales/en/backend.json"
        template = OBJECT_TRANSFER_ERRORS.get(template) or json.loads(dictionary.read_text(encoding="utf-8")).get(template, template)
    return template.format(**params)


def plan_attachment(args):
    """Keep file bytes outside JSON messages and all storage targets explicit."""
    base = f"/api/rooms/{args.room}/attachments"
    if args.action == "list":
        params = {"page": args.page, "message_id": args.message, "name": args.name, "submission_id": args.submission_id}
        return RequestPlan(base, params={key: value for key, value in params.items() if value is not None})
    if args.action == "upload":
        path = Path(args.file)
        try:
            if not path.is_file():
                raise CliError("上传路径须为文件")
        except OSError as error:
            raise CliError(f"无法读取上传文件: {error}") from error
        metadata = {"actor": require_actor(args), "file_name": path.name, "submission_id": args.submission_id}
        return RequestPlan(base, "POST", params=metadata, upload_file=str(path))
    if args.action == "download":
        if args.dest is not None and (not args.dest or not Path(args.dest).parent.is_dir()):
            raise CliError("--dest 的父目录须已存在")
        return RequestPlan(f"{base}/{args.id}/content", params={"download": "1"}, download_file=args.dest or "")
    return RequestPlan(f"{base}/{args.id}")


def plan_turn(args):
    """Separate creating an assignment from external notification delivery."""
    base = f"/api/rooms/{args.room}"
    if args.action == "list":
        params = {"page": args.page}
        if args.submission_id:
            params["submission_id"] = args.submission_id
        return RequestPlan(base + "/turns", params=params)
    if args.action == "roster":
        return RequestPlan(base + "/turns/roster")
    if args.action == "order":
        return RequestPlan(base + "/speaking-order")
    if args.action == "reorder":
        return RequestPlan(base + "/speaking-order", "POST", {"revision": args.revision, "order": args.member})
    if args.action == "create":
        return RequestPlan(base + "/turns", "POST", turn_payload(args))
    if args.action == "continue":
        return RequestPlan(base + "/turns/continue", "POST", {"actor": require_actor(args), "revision": args.roster})
    if args.action == "ask":
        return RequestPlan(base + "/turns/ask", "POST", {"actor": require_actor(args), "revision": args.roster,
                           "request_id": args.request, "expert": args.expert, "submission_id": args.submission_id})
    path = f"{base}/turns/{args.id}"
    if args.action == "cancel":
        status = "cancelled"
        return RequestPlan(path, "POST", {"actor": require_actor(args), "status": status})
    return RequestPlan(path)


def turn_payload(args):
    """Build one arrangement or an ordered round plan from a UTF-8 JSON array."""
    payload = {"actor": require_actor(args), "submission_id": args.submission_id}
    question = text_field(args, "question")
    if args.plan_file is not None:
        if args.expert or question is not None:
            raise CliError("--plan-file 不能与 --expert / --question 同时使用")
        try:
            turns = json.loads(read_input(args.plan_file))
        except ValueError as error:
            raise CliError(f"无效 JSON: {error}") from error
        if not isinstance(turns, list) or not all(isinstance(item, dict) for item in turns):
            raise CliError("--plan-file 必须是由 expert、question 对象组成的数组")
        return {**payload, "turns": turns, "roster": args.roster}
    if not args.expert or question is None:
        raise CliError("需要 --expert 与 --question/--question-file，或改用 --plan-file")
    return {**payload, "expert": args.expert, "question": question, "roster": args.roster}


def plan_state(args):
    """Keep a host summary's cutoff explicit instead of assuming latest means read."""
    base = f"/api/rooms/{args.room}"
    if args.action == "decision":
        return RequestPlan(f"{base}/scheduler-decisions/{args.id}")
    if args.action == "view":
        return RequestPlan(base, view="state", params=read_context_params(args))
    if args.until < 0:
        raise CliError("--until 不能小于 0")
    payload = {"actor": require_actor(args), "text": text_field(args, "body"), "until": args.until}
    brief = text_field(args, "brief")
    if brief is not None:
        if len(brief.strip()) > MAX_BRIEF_LENGTH:
            raise CliError(f"主持简报最多 {MAX_BRIEF_LENGTH} 个 Unicode 字符；不会自动截断")
        payload["brief"] = brief
    return RequestPlan(base + "/state", "POST", payload, "state")


def plan_api(args):
    """Allow literal HTTP requests only under the selected site's API/read roots."""
    path = urlsplit(args.path)
    decoded = unquote(path.path)
    if (path.scheme or path.netloc or path.fragment or "\\" in decoded
            or not decoded.startswith(("/api/", "/r/")) or ".." in decoded.split("/")):
        raise CliError("api 路径必须是本站 /api/... 或 /r/...，不能切换主机或包含 ..")
    if args.method == "GET" and args.input:
        raise CliError("GET 不接受 --input；查询条件直接写在路径中")
    if args.method == "POST" and not args.input:
        raise CliError("POST 需要 --input JSON文件（或 -）")
    return RequestPlan(args.path, args.method, read_object(args.input) if args.input else None)


def plan_run(args):
    """Build one revision-bound discussion-session lifecycle request."""
    path = f"/api/rooms/{args.room}/discussion"
    if args.action == "view":
        return RequestPlan(path)
    body = {"action": "end" if args.action == "stop" else args.action}
    if args.action == "start" and bool(args.request) == bool(args.revision):
        raise CliError("run start 须二选一：房主用 --revision，主持人用 --request（discuss_start 请求编号）")
    if args.revision:
        body["revision"] = args.revision
    if args.action == "start" and args.request:
        body["request_id"] = args.request
    if args.action == "start":
        goal = text_field(args, "goal")
        if goal is not None:
            body["goal"] = goal
        limits = {key: getattr(args, key) for key in ("max_rounds", "max_minutes", "execution_minutes")
                  if hasattr(args, key)}
        if limits:
            body["limits"] = limits
        if args.submission_id:
            body["submission_id"] = args.submission_id
    return RequestPlan(path, "POST", body)


def plan_goal(args):
    """Build one goal request; budgets and the objective are sent only when given."""
    path = f"/api/rooms/{args.room}/goal"
    if args.action == "view":
        return RequestPlan(path)
    body = {"action": args.action}
    objective = text_field(args, "objective") if args.action in ("start", "update") else None
    if objective is not None:
        body["objective"] = objective
    note = text_field(args, "note") if args.action in ("done", "block", "state") else None
    if note is not None:
        body["note"] = note
    if args.action == "state":
        body["state"] = args.state
    for key in ("max_continues", "max_minutes", "idle_seconds", "minutes"):
        if hasattr(args, key):
            body[key] = getattr(args, key)
    if args.action == "start":
        if bool(args.request) == bool(args.revision):
            raise CliError("goal start 须二选一：主持人用 --request（goal_start 请求编号），房主用 --revision")
        if args.request:
            body["request_id"] = args.request
    if getattr(args, "revision", None):
        body["revision"] = args.revision
    return RequestPlan(path, "POST", body)


def plan_mode(args):
    """Read the open mode, or complete it with the revision read from mode view."""
    path = f"/api/rooms/{args.room}/mode"
    if args.action == "view":
        return RequestPlan(path)
    body = {"action": "done", "revision": args.revision}
    note = text_field(args, "note")
    if note is not None:
        body["note"] = note
    return RequestPlan(path, "POST", body)


def plan_execution(args):
    """Read or fail one durable member execution."""
    execution_id = args.id or bound_execution(args)
    if not execution_id:
        raise CliError("请指定执行编号，或使用绑定了执行的凭据")
    path = f"/api/rooms/{args.room}/executions/{execution_id}"
    if args.action == "view":
        return RequestPlan(path)
    if args.action == "status":
        return RequestPlan(path, view="execution_status")
    if args.action == "proposal":
        params = read_context_params(args)
        if args.path:
            params["path"] = args.path
        return RequestPlan(path + ("/proposal/diff" if args.diff or args.path else "/proposal"), params=params)
    return RequestPlan(path, "POST", {"action": "fail", "reason": args.reason})


def plan_member(args):
    """Register with the credential file; the token itself decides which member this is."""
    if args.action == "review-capability":
        return RequestPlan(f"/api/rooms/{args.room}/members/{args.id}/review-capability")
    if not load_access(args):
        raise CliError("注册须使用成员自己的凭据（--access-file、DISCUSS_ACCESS_FILE 或 DISCUSS_ACCESS）")
    return RequestPlan(f"/api/rooms/{args.room}/register", "POST", {})


def plan_review(args):
    """Read eligible reviewers without creating a request or changing permissions."""
    if args.action == "roster":
        return RequestPlan(f"/api/rooms/{args.room}/reviews/roster")
    if args.action == "ready":
        return RequestPlan(f"/api/rooms/{args.room}/reviews/{args.batch}/ready")
    return RequestPlan(f"/api/rooms/{args.room}/reviews/advance", "POST", {
        "actor": require_actor(args), "batch_id": args.batch, "revision": args.revision, "submission_id": args.submission_id})


def plan_sequence(args):
    """Read a relay, or continue a loop bound to its one checkpoint request."""
    if args.action == "view":
        return RequestPlan(f"/api/rooms/{args.room}/sequences/{args.id}")
    note = text_field(args, "note")
    return RequestPlan(f"/api/rooms/{args.room}/sequences/continue", "POST", {"actor": require_actor(args), "request_id": args.request,
                                                                               **({"proceed": True} if args.proceed else {}),
                                                                               **({"note": note} if note else {})})


def question_choices(values):
    """`--choice item=option` pairs as {item: [options]}."""
    choices = {}
    for value in values:
        item, separator, option = value.partition("=")
        if not separator or not item or not option:
            raise CliError("--choice 须写成 题目id=选项id")
        choices.setdefault(item, []).append(option)
    return choices


def plan_question(args):
    """Read questions, or write one bound to the version read (asks are bound to the credential's execution)."""
    base = f"/api/rooms/{args.room}/questions"
    if args.action == "list":
        params = {"submission_id": args.submission_id} if args.submission_id else {"status": "all"} if args.all else None
        return RequestPlan(base, params=params)
    if args.action == "view":
        return RequestPlan(f"{base}/{args.id}")
    if args.action == "ask":
        draft = read_object(args.file)
        body = {**draft, "actor": require_actor(args), "submission_id": args.submission_id}
        if "request_ids" not in draft:
            execution_id = bound_execution(args)
            if not execution_id:
                raise CliError("提问须使用绑定了执行的任务凭据；手动接入成员在 JSON 里写 request_ids")
            body["execution_id"] = execution_id
        return RequestPlan(base, "POST", body)
    body = {"version": args.version}
    if args.action != "cancel":
        body.update(choices=question_choices(args.choice), submission_id=args.submission_id)
        text = text_field(args, "text")
        if text is not None:
            body["text"] = text
    if args.action == "answer":
        body["action"] = args.answer_action
        if args.custom:
            # Per-question free answers go as DeepSeek Harness answers: [{id, selected, custom}].
            customs = {item: text for item, _, text in (value.partition("=") for value in args.custom)}
            if any(not item or not text for item, text in customs.items()):
                raise CliError("--custom 须写成 题目id=回答")
            choices = body.pop("choices")
            body["answers"] = [{"id": item, "selected": choices.get(item, []), **({"custom": customs[item]} if item in customs else {})}
                               for item in dict.fromkeys([*choices, *customs])]
    if args.action in ("recommend", "decide"):
        body["actor"] = require_actor(args)
        execution_id = bound_execution(args)
        if execution_id:
            body["execution_id"] = execution_id
    return RequestPlan(f"{base}/{args.id}/{args.action}", "POST", body)


def plan_search(args):
    """Send the same search parameters as the page, with any bound room read context."""
    params = {"q": args.keyword, **{key: str(int(getattr(args, key))) for key in ("case", "word", "regex")}}
    if args.search_room is None:
        return RequestPlan("/api/search", params={**params, "archived": "1", "order": args.order})
    args.room = args.search_room
    return RequestPlan(f"/api/rooms/{args.room}/search", params={**params, **read_context_params(args)})


def attach_mirror_proposal(args, plan):
    """Read the current remote file statuses before deriving the submission identifier."""
    if not getattr(args, "changes", False) and not getattr(args, "patch_file", None):
        return
    access = load_access(args)
    if access.get("transport") != "external" or not args.execution or args.kind != "chat":
        raise CliError("变更提案只能随外部成员的执行回答提交 / A proposal requires an external execution answer")
    if getattr(args, "dry_run", False):
        raise CliError("提案须联网检查，不能与 --dry-run 同用 / Proposals require a remote check and cannot use --dry-run")
    options = {}
    if args.root is not None:
        options["root"] = args.root
    if args.patch_file is not None:
        options["patch_file"] = args.patch_file
    timeout = getattr(args, "timeout", DEFAULT_TIMEOUT)
    if plan.body.get("submission_id") and recover_mirror_answer(plan, access, timeout):
        return
    try:
        plan.body["proposal"] = external_send(plan, access, timeout, options)["proposal"]
    except CliError as error:
        if error.details.get("http_status") != 409 or not recover_mirror_answer(plan, access, timeout):
            raise


def recover_mirror_answer(plan, access, timeout):
    """Look up an accepted answer without rerunning remote mirror checks or submitting a new patch."""
    body = plan.body
    identifier = body.get("submission_id")
    execution_id = body["execution_id"]
    try:
        if identifier:
            listing = RequestPlan(plan.path, params={"submission_id": identifier})
            messages = external_send(listing, access, timeout).get("messages", [])
            if not any(item.get("submission_id") == identifier for item in messages):
                return False
        proposal = external_send(RequestPlan(f"{plan.path.rsplit('/', 1)[0]}/executions/{execution_id}/proposal"),
                                 access, timeout)
        message_id = proposal.get("message_id")
        if not message_id:
            return False
        message = external_send(RequestPlan(f"{plan.path}/{message_id}"), access, timeout)
    except CliError:
        return False
    if (message.get("withdrawn") or not message.get("submission_id")
            or (identifier and message["submission_id"] != identifier)
            or message.get("execution_id") != execution_id or message.get("author") != body["author"]):
        return False
    if (message.get("text") != body["text"].strip() or message.get("reply_to") != body.get("reply_to")
            or (message.get("summary") or "") != (body.get("summary") or "").strip()):
        if identifier:
            raise CliError("提交编号已用于不同回答 / Submission ID belongs to a different answer", 1, http_status=409)
        return False
    body["submission_id"] = message["submission_id"]
    plan.recovered_answer = {"message": message, "duplicate": True, "recovered": True}
    return True


def build_plan(args):
    """Validate local input before constructing any network request."""
    stdin_count = sum(value == "-" for key, value in vars(args).items()
                      if key.endswith("_file") or key == "input")
    if stdin_count > 1:
        raise CliError("一次命令只能有一个字段从标准输入读取")
    handlers = {"room": plan_room, "message": plan_message, "search": plan_search, "turn": plan_turn,
                "attachment": plan_attachment,
                "state": plan_state, "api": plan_api,
                "run": plan_run, "goal": plan_goal, "mode": plan_mode, "execution": plan_execution, "member": plan_member, "review": plan_review, "sequence": plan_sequence, "question": plan_question}
    bind_room(args)
    plan = RequestPlan("/api/health") if args.resource == "health" else handlers[args.resource](args)
    attach_mirror_proposal(args, plan)
    fill_submission_id(args, plan)
    if getattr(args, "dry_run", False) and plan.method != "POST" and plan.download_file is None:
        raise CliError("--dry-run 仅用于写入命令；读取命令本身不会修改数据")
    if plan.body is not None and len(json.dumps(plan.body, ensure_ascii=False).encode("utf-8")) > MAX_BODY_BYTES:
        raise CliError(f"请求体超过服务端限制 {MAX_BODY_BYTES} 字节")
    return plan


def resolve_site(args):
    """Resolve the flag, then the environment, then the site the access file is bound to; never a built-in default."""
    site = getattr(args, "site", None) or os.getenv("DISCUSS_URL", "")
    if not site:
        # The credential's own site is the only place it is ever sent back to.
        site = str(load_access(args).get("site", ""))
    parsed = urlsplit(site)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username
            or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/")):
        raise CliError("请用 --site、DISCUSS_URL 或凭据（--access-file / DISCUSS_ACCESS_FILE / DISCUSS_ACCESS）指定 http(s)://主机[:端口]，不带路径、凭据或查询")
    try:
        parsed.port
    except ValueError as error:
        raise CliError(str(error)) from error
    return site.rstrip("/")


def decode_response(response, plan):
    """Decode the expected payload while identifying uncertain write responses."""
    if plan.download_file is not None:
        return save_attachment_response(response, plan.download_file, plan.limit_mib, plan.download_metadata)
    try:
        text = response.read().decode("utf-8-sig")
        if plan.path.startswith("/r/") and plan.method == "GET":
            if "text/plain" not in response.headers.get("Content-Type", ""):
                raise ValueError("预期纯文本响应")
            return text
        value = json.loads(text)
        if not isinstance(value, dict):
            raise ValueError("预期 JSON 对象")
        return value
    except (ValueError, UnicodeError) as error:
        raise CliError("响应不是预期的 UTF-8 / JSON 内容", 3,
                       outcome="unknown" if plan.method == "POST" else "unavailable") from error


def save_attachment_response(response, destination, limit_mib, metadata=None):
    """Validate chunks of the response before publishing an exclusive local file."""
    maximum = None if limit_mib is None else limit_mib * FILE_CHUNK_BYTES
    metadata = metadata or {}
    headers = getattr(response, "headers", {})
    length = headers.get("Content-Length")
    expected = metadata.get("sha256") or headers.get("X-Content-SHA256")
    size, digest = 0, hashlib.sha256()
    path = Path(destination)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as target:
            temporary = Path(target.name)
            for chunk in iter(lambda: response.read(FILE_CHUNK_BYTES), b""):
                size += len(chunk)
                if maximum is not None and size > maximum:
                    raise CliError(attachment_text("附件下载不完整或超过 {limit} MiB；未保存文件", limit=limit_mib), 3, outcome="unavailable")
                if size > metadata.get("size", size):
                    raise CliError(attachment_text("附件下载不完整或大小不符；未保存文件"), 3, outcome="unavailable")
                digest.update(chunk)
                target.write(chunk)
        sha256 = digest.hexdigest()
        if (size != metadata.get("size", size) or length is not None and size != int(length)
                or expected and expected != sha256):
            raise CliError(attachment_text("附件下载不完整或大小不符；未保存文件"), 3, outcome="unavailable")
        if os.name == "nt":
            temporary.rename(path)
        else:
            os.link(temporary, path)
    except OSError as error:
        raise CliError(f"无法保存附件；不会覆盖已有文件: {error}") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return {"path": str(path.resolve()), "size": size, "sha256": sha256}


def loopback_site(url):
    """Use direct transport only for explicit loopback hosts."""
    return urlsplit(url).hostname in ("127.0.0.1", "localhost", "::1")


def local_upload_chunks(path, size):
    """Open and read at most the size advertised for one transport attempt."""
    with Path(path).open("rb") as source:
        if os.fstat(source.fileno()).st_size != size:
            raise OSError("Attachment changed before uploading")
        remaining = size
        while remaining:
            chunk = source.read(min(FILE_CHUNK_BYTES, remaining))
            if not chunk:
                raise OSError("Attachment changed while uploading")
            remaining -= len(chunk)
            yield chunk


def request_data(plan):
    """Load a bounded file for binary upload, or encode ordinary JSON requests."""
    if plan.upload_file is not None:
        if plan.upload_size is not None:
            return local_upload_chunks(plan.upload_file, plan.upload_size)
        try:
            with Path(plan.upload_file).open("rb") as source:
                data = source.read(plan.limit_mib * 1024 * 1024 + 1)
        except OSError as error:
            raise CliError(f"无法读取上传文件: {error}") from error
        if len(data) > plan.limit_mib * 1024 * 1024:
            raise CliError(attachment_text("单个附件最多 {limit} MiB", limit=plan.limit_mib))
        return data
    return json.dumps(plan.body, ensure_ascii=False).encode("utf-8") if plan.body is not None else None


def attachment_request(plan, url, timeout, headers):
    """Send a JSON control request to the same room site, never to the object host."""
    target = urlsplit(url)._replace(path=plan.path, query=urlencode(plan.params or {}), fragment="").geturl()
    return send_request(plan, target, timeout, headers)


def object_transfer_url(url):
    """Accept only an explicit HTTP(S) transfer URL without embedded credentials."""
    try:
        parts = urlsplit(url)
        if (parts.scheme in ("http", "https") and parts.hostname
                and parts.username is None and parts.password is None and not parts.fragment):
            return url
    except (AttributeError, TypeError, ValueError):
        pass
    raise CliError(attachment_text("对象存储凭证响应无效"), 3, outcome="unavailable")


def object_form(fields, boundary):
    """Preserve all signed form fields and place the file part after them."""
    prefix = bytearray()
    for name, value in fields.items():
        if not re.fullmatch(r"[A-Za-z0-9_-]+", name) or not isinstance(value, str):
            raise CliError(attachment_text("对象存储凭证响应无效"), 3, outcome="unknown")
        prefix.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8"))
    mime = fields.get("Content-Type", "application/octet-stream")
    if not re.fullmatch(r"[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+", mime):
        raise CliError(attachment_text("对象存储凭证响应无效"), 3, outcome="unknown")
    prefix.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\n'
                  f'Content-Type: {mime}\r\n\r\n'.encode("ascii"))
    return bytes(prefix), f"\r\n--{boundary}--\r\n".encode("ascii")


def upload_object_bytes(path, size, upload, timeout):
    """Stream the multipart file directly to COS with an explicit request length."""
    url = object_transfer_url(upload["url"])
    boundary = uuid.uuid4().hex
    fields = upload["fields"]
    prefix, suffix = object_form(fields, boundary)

    def parts():
        yield prefix
        with path.open("rb") as source:
            remaining = size
            while remaining:
                chunk = source.read(min(FILE_CHUNK_BYTES, remaining))
                if not chunk:
                    raise OSError("Attachment changed while uploading")
                remaining -= len(chunk)
                yield chunk
        yield suffix

    request = Request(url, data=parts(), method="POST", headers={
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(prefix) + size + len(suffix)),
    })
    try:
        with build_opener(NoRedirect()).open(request, timeout=timeout):
            pass
    except (URLError, OSError, HTTPException, ValueError) as error:
        if isinstance(error, HTTPError):
            error.close()
        raise CliError(attachment_text("对象存储上传未完成；请沿用原提交编号重试"), 3, outcome="unknown") from error


def upload_object_attachment(plan, url, timeout, headers, size):
    """Reserve a room attachment, send its bytes to COS, then verify completion at the room."""
    path = Path(plan.upload_file)
    if size > MAX_OBJECT_BYTES:
        raise CliError(attachment_text("单个附件最多 {limit} MiB", limit=MAX_OBJECT_BYTES // FILE_CHUNK_BYTES))
    fields = {**plan.params, "size": size, "content_type": mimetypes.guess_type(path.name)[0] or "application/octet-stream"}
    try:
        reserved = attachment_request(RequestPlan(f"{plan.path}/object", "POST", fields), url, timeout, headers)
    except CliError as error:
        if error.details.get("http_status") == 409 and str(error) in ("对象存储未配置", "Object storage is not configured"):
            raise CliError(attachment_text("单个附件最多 {limit} MiB", limit=plan.limit_mib)) from error
        raise
    attachment = reserved["attachment"]
    if attachment.get("stored"):
        return {"attachment": attachment, "duplicate": True}
    if not re.fullmatch(r"[a-f0-9]{32}", attachment["id"]):
        raise CliError(attachment_text("对象存储凭证响应无效"), 3, outcome="unknown")
    identifier = attachment["id"]
    upload_object_bytes(path, size, reserved["upload"], timeout)
    return attachment_request(RequestPlan(f"{plan.path}/{identifier}/complete", "POST", {}),
                              url, timeout, headers)


def download_object_attachment(destination, link, timeout):
    """Write to a sibling .part file and publish only after checking its length."""
    url = object_transfer_url(link["url"])
    size = link["size"]
    if type(size) is not int or not 0 <= size <= MAX_OBJECT_BYTES:
        raise CliError(attachment_text("对象存储凭证响应无效"), 3, outcome="unavailable")
    path = Path(destination)
    partial = path.with_name(f".{uuid.uuid4().hex}.part")
    verified = partial.with_name(f".codiscuss-{uuid.uuid4().hex}.part")
    identity = None
    deadline = time.monotonic() + TRANSFER_SECONDS
    try:
        with build_opener(NoRedirect()).open(Request(url), timeout=timeout) as response, partial.open("xb") as target:
            identity = os.fstat(target.fileno())
            remaining = size
            for chunk in iter(lambda: response.read(FILE_CHUNK_BYTES), b""):
                if time.monotonic() >= deadline:
                    raise TimeoutError("Attachment transfer exceeded its time limit")
                remaining -= len(chunk)
                if remaining < 0:
                    raise OSError("Object is larger than declared")
                target.write(chunk)
            if remaining:
                raise OSError("Incomplete object")
        # Freeze the candidate name before checking identity so a competing retry cannot publish its partial bytes.
        partial.rename(verified)
        candidate = verified.stat()
        if not os.path.samestat(identity, candidate) or candidate.st_size != size:
            raise OSError("Staged object changed before publishing")
        # Windows rename refuses an existing target. On POSIX a hard link publishes atomically without overwriting.
        if os.name == "nt":
            verified.rename(path)
        else:
            os.link(verified, path)
    except (URLError, OSError, HTTPException, ValueError) as error:
        if isinstance(error, HTTPError):
            error.close()
        raise CliError(attachment_text("对象存储下载不完整或无法写入；未保存文件"), 3, outcome="unavailable") from error
    finally:
        verified.unlink(missing_ok=True)
        try:
            if identity is not None and os.path.samestat(identity, partial.stat()):
                partial.unlink(missing_ok=True)
        except FileNotFoundError:
            pass
    return {"path": str(path.resolve()), "size": size, "sha256": ""}


def reuse_attachment(path, metadata):
    """Only reuse a regular file of the declared size and, for ordinary attachments, the same SHA-256."""
    if not path.exists() and not path.is_symlink():
        return None
    error = attachment_text("已有文件与附件不符，不会覆盖")
    if path.is_symlink() or not path.is_file() or path.stat().st_size != metadata.get("size"):
        raise CliError(error, 2)
    digest = ""
    if metadata.get("storage") != "object":
        hashed = hashlib.sha256()
        with path.open("rb") as file:
            for chunk in iter(lambda: file.read(FILE_CHUNK_BYTES), b""):
                hashed.update(chunk)
        digest = hashed.hexdigest()
        if digest != metadata.get("sha256"):
            raise CliError(error, 2)
    return {"path": str(path.resolve()), "size": metadata["size"], "sha256": digest, "reused": True}


def cached_from_room(plan, url, timeout, headers, attachment, home):
    """Cache authenticated room bytes on this computer. The link is obtained only on a cache miss."""
    room, identifier = plan.path.split("/")[3:6:2]
    source = source_key(url, room, attachment)

    def download(destination):
        if attachment.get("storage") == "object":
            link = attachment_request(RequestPlan(plan.path, params={"link": "1"}), url, timeout, headers)
            if link.get("size") != attachment["size"]:
                raise CacheError("附件下载不完整或大小不符；未保存文件")
            download_object_attachment(destination, link, timeout)
        else:
            partial = destination.with_name(f".{uuid.uuid4().hex}.part")
            try:
                explicit = RequestPlan(plan.path, params=plan.params, download_file=str(partial),
                                       limit_mib=None if loopback_site(url) else ATTACHMENT_POLICY["max_mib"],
                                       download_metadata=attachment)
                result = send_prepared_request(explicit, url, timeout, headers)
                if result["sha256"] != attachment.get("sha256") or result["size"] != attachment["size"]:
                    raise CacheError("附件下载不完整或大小不符；未保存文件")
                partial.replace(destination)
            finally:
                partial.unlink(missing_ok=True)

    return get_cached_attachment(home, (identifier, source), attachment, download,
                                 lease=plan.cache_lease, timeout=max(timeout, TRANSFER_SECONDS))


def require_object_download_available(attachment):
    """Reject expired or deleted cloud attachments before reusing a local copy."""
    if attachment.get("storage") != "object":
        return
    deadline, cleared = attachment.get("expires_at"), attachment.get("cleared_at")
    expired = False
    if deadline:
        try:
            expires_at = datetime.fromisoformat(deadline.replace("Z", "+00:00"))
            cutoff = datetime.fromisoformat(cleared.replace("Z", "+00:00")) if cleared else datetime.now(timezone.utc)
            expired = expires_at.replace(tzinfo=expires_at.tzinfo or timezone.utc) <= cutoff.replace(tzinfo=cutoff.tzinfo or timezone.utc)
        except (TypeError, ValueError):
            pass
    if expired or cleared:
        message = "临时文件已过期" if expired else "已删除"
        raise CliError(attachment_text(message), 1, http_status=410, outcome="unavailable")


def default_cached_download(plan, url, timeout, headers, attachment):
    """Let the local service write its own cache when the calling member may not."""
    return project_cached_attachment(plan, attachment, room_attachment_cache(plan, url, timeout, headers, attachment))


def room_attachment_cache(plan, url, timeout, headers, attachment):
    """Get the verified cache result before projecting it into a task or download directory."""
    origin = urlsplit(url)
    if origin.scheme == "http" and loopback_site(url):
        try:
            cache = RequestPlan(plan.path.removesuffix("/content") + "/cache", "POST", body={"lease": plan.cache_lease})
            result = attachment_request(cache, url, max(timeout, TRANSFER_SECONDS), headers)
            if result.get("cached") is True:
                return result
        except CliError as error:
            if error.details.get("http_status") != 404:
                raise
    home = os.getenv("DISCUSS_SERVICE_HOME") or Path.home() / ".codiscuss"
    try:
        result = cached_from_room(plan, url, timeout, headers, attachment, home)
    except CacheError as error:
        raise CliError(attachment_text(str(error)), 3, outcome="unavailable") from error
    return result


def copy_cached_task_attachment(plan, url, timeout, headers, attachment):
    """Copy the cache into a writable task folder without sharing the cache inode."""
    try:
        cached = room_attachment_cache(plan, url, timeout, headers, attachment)
        path = unredirected(Path(cached["path"]))
        with path.open("rb") as source:
            result = save_attachment_response(source, plan.download_file, None, attachment)
        return {**result, "reused": cached.get("reused", False)}
    except CliError as error:
        if error.details.get("http_status") in (401, 403, 410):
            raise
    except (CacheError, KeyError, OSError, RuntimeError, TypeError):
        pass
    return None


def project_cached_attachment(plan, attachment, result):
    """Expose a verified cache file inside this execution's readable runtime folder."""
    if not isinstance(plan.attachment_directory, str) or not plan.attachment_directory:
        return result
    root = Path(plan.attachment_directory)
    identifier = plan.path.split("/")[-2]
    source = Path(result["path"])
    try:
        unredirected(source)
        destination = checked_path(root, identifier, attachment["file_name"])
        destination.parent.mkdir(parents=True, exist_ok=True)
        unredirected(destination)
        try:
            os.link(source, destination)
        except FileExistsError:
            unredirected(destination)
            if destination.exists() and destination.samefile(source):
                return {**result, "path": str(destination), "reused": True}
            replace_attachment_link(source, destination)
    except (CacheError, OSError, RuntimeError):
        return attachment_projection_fallback(plan, source, result)
    return {**result, "path": str(destination)}


def replace_attachment_link(source, destination):
    """Replace a stale projection only after a fresh link was created beside it."""
    temporary = unredirected(destination.with_name(f".{uuid.uuid4().hex}.link"))
    os.link(source, temporary)
    try:
        os.replace(temporary, unredirected(destination))
    finally:
        temporary.unlink(missing_ok=True)


def attachment_projection_fallback(plan, source, result):
    """Keep the cache result and flag it when the member may not be able to read it."""
    if isinstance(plan.attachment_read_scope, dict):
        try:
            roots = file_scope_roots(plan.attachment_read_scope, "read")
            if within(source.resolve(), roots):
                return result
        except (OSError, RuntimeError):
            pass
    return {**result, "note": attachment_text(ATTACHMENT_PROJECTION_NOTE)}


def http_error(error, plan):
    """Retain useful API errors and distinguish rejected from uncertain writes."""
    try:
        body = error.read().decode("utf-8")
        value = json.loads(body)
        message = value.get("error", body) if isinstance(value, dict) else body
    except (ValueError, UnicodeError, OSError, HTTPException):
        value, message = None, f"HTTP {error.code}: {error.reason}"
    if isinstance(value, dict) and value.get("code") == "adopted":
        message = f"{message}。{proactive_hint(error.filename, plan.path, value.get('member', ''))}"
    if error.code == 410 and message in ("临时文件已过期", "已删除"):
        message = attachment_text(message)
    uncertain = plan.method == "POST" and error.code >= 500
    return CliError(str(message), 1, http_status=error.code,
                    outcome="unknown" if uncertain else "rejected")


# A taken-over member's proactive credential, written by the local service into its runtime folder (runner/free_runner.mjs).
PROACTIVE_ACCESS_FILE = "proactive.access.json"


def proactive_access_path(site, room, member):
    """The proactive credential the local service wrote when it took this member's session over, or '' when none is here."""
    home = Path(os.getenv("DISCUSS_SERVICE_HOME") or Path.home() / ".codiscuss")
    try:
        configs = json.loads((home / "rooms.json").read_text(encoding="utf-8")).get("configs") or []
    except (OSError, ValueError, AttributeError):
        return ""
    folder = hashlib.sha256(str(member).encode("utf-8")).hexdigest()[:16]
    for config_path in configs:
        try:
            config = json.loads(Path(config_path).read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            continue
        if not isinstance(config, dict) or str(config.get("site", "")).rstrip("/") != site or config.get("room") != room:
            continue
        directory = Path(config_path).parent / (config.get("data_directory") or f"discussion-{room}")
        path = directory / "members" / folder / PROACTIVE_ACCESS_FILE
        if path.is_file():
            return str(path.resolve())
    return ""


def proactive_hint(url, path, member):
    """Point a taken-over member at the credential it may speak proactively with, found on this machine."""
    parts = urlsplit(url or "")
    match = re.match(r"^/api/rooms/([^/]+)", path)
    found = proactive_access_path(f"{parts.scheme}://{parts.netloc}", match.group(1), member) if match and member else ""
    if found:
        return f"主动发言请改用 --access-file {found}"
    return "这台电脑上找不到它：确认本机服务已接管该成员（网页成员卡片显示本机托管），或在接管它的那台电脑上运行"


def connection_refused(error):
    """Whether the request failed before anything reached the site."""
    cause = error.reason if isinstance(error, URLError) else error
    return isinstance(cause, ConnectionRefusedError)


ENTRY_KEY_VARIABLE = "DISCUSS_ENTRY_KEY_FILE"
ENTRY_PORT_VARIABLE = "DISCUSS_ENTRY_PORT"
ENTRY_KEY_PATTERN = re.compile(r"^[0-9a-f]{64}$")
ENTRY_NONCE_PATTERN = re.compile(r"^[0-9a-f]{32}$")
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def local_entry_port(home):
    """Return the port of the protected instance, falling back to its service settings."""
    value = os.getenv(ENTRY_PORT_VARIABLE, "")
    if value.isascii() and value.isdecimal() and 0 < int(value) <= 65535:
        return int(value)
    try:
        return int(json.loads((home / "local-settings.json").read_text(encoding="utf-8")).get("port") or 8765)
    except (OSError, ValueError, TypeError, AttributeError):
        return 8765


def entry_key(url):
    """Load the key only for its protected loopback port. An unusable configured key stops the request."""
    home = Path(os.getenv("DISCUSS_SERVICE_HOME") or Path.home() / ".codiscuss")
    target = urlsplit(url)
    port = target.port or (443 if target.scheme == "https" else 80)
    if target.hostname not in LOOPBACK_HOSTS:
        return ""
    fallback = home / "local" / "site-key.json"
    path = os.getenv(ENTRY_KEY_VARIABLE) or (fallback if fallback.is_file() else "")
    if not path or port != local_entry_port(home):
        return ""
    try:
        key = json.loads(Path(path).read_text(encoding="utf-8")).get("key")
    except (OSError, ValueError, AttributeError):
        key = None
    if not isinstance(key, str) or not ENTRY_KEY_PATTERN.match(key):
        raise CliError("这个工作台开启了入口保护，但读不到它的密钥，请求没有发出", 3, outcome="unavailable")
    return key


def entry_proof(key, purpose, nonce):
    """HMAC-SHA256 of ``purpose|nonce`` under the hexadecimal key (backend/entry_guard.py)."""
    return hmac.new(bytes.fromhex(key), f"{purpose}|{nonce}".encode("ascii"), hashlib.sha256).hexdigest()


def open_protected(url, method, data, headers, timeout, key):
    """Send one request to a protected instance on a connection where the instance first proved its key.

    The connection never reopens by itself (``auto_open = 0``): a hello that announces closing, or a connection that
    drops after it, ends the attempt instead of sending the request on a new, unverified connection.
    """
    parts = urlsplit(url)
    connection = http.client.HTTPConnection(parts.hostname, parts.port or (443 if parts.scheme == "https" else 80), timeout=timeout)
    connection.auto_open = 0
    connection.connect()
    nonce = secrets.token_hex(16)
    connection.request("GET", "/_instance/hello", headers={"X-CoDiscuss-Nonce": nonce})
    hello = connection.getresponse()
    hello.read()
    challenge = hello.getheader("X-CoDiscuss-Nonce", "")
    if (hello.status != 204 or hello.will_close or not ENTRY_NONCE_PATTERN.match(challenge)
            or not hmac.compare_digest(hello.getheader("X-CoDiscuss-Proof", ""), entry_proof(key, "instance", nonce))):
        connection.close()
        raise CliError("无法确认这是目标工作台，请求没有发出", 3, outcome="unavailable")
    path = parts.path + (f"?{parts.query}" if parts.query else "")
    connection.request(method, path, body=data, headers={**headers, "X-CoDiscuss-Entry": entry_proof(key, "entry", challenge)})
    response = connection.getresponse()
    if response.status >= 400:
        raise HTTPError(url, response.status, response.reason, response.headers, response)
    return response


def prepare_attachment_upload(plan, url, timeout, headers):
    """Select COS for eligible oversize uploads, otherwise set the binary upload cap."""
    try:
        policy = attachment_request(RequestPlan("/api/attachment-limit"), url, timeout, headers)
    except CliError as error:
        if error.details.get("http_status") != 404:
            raise
        policy = {"limit_mib": 20}  # Sites predating configurable attachment limits.
    limit = policy.get("limit_mib")
    if type(limit) is not int or not ATTACHMENT_POLICY["min_mib"] <= limit <= ATTACHMENT_POLICY["max_mib"]:
        raise CliError(attachment_text("站点附件上限无效"))
    plan.limit_mib = limit
    try:
        size = Path(plan.upload_file).stat().st_size
    except OSError as error:
        raise CliError(f"无法读取上传文件: {error}") from error
    if loopback_site(url) and policy.get("local_cli_upload") is True:
        plan.upload_size = size
        return None
    threshold = policy.get("object_storage_threshold_mib")
    if type(threshold) is not int or not ATTACHMENT_POLICY["min_mib"] <= threshold <= limit:
        threshold = limit  # Older sites only accept an object above the ordinary attachment cap.
    if policy.get("object_storage_enabled") is True and size > threshold * FILE_CHUNK_BYTES:
        return upload_object_attachment(plan, url, timeout, headers, size)
    if size > limit * FILE_CHUNK_BYTES:
        raise CliError(attachment_text("单个附件最多 {limit} MiB", limit=limit))
    return None


def send_request(plan, url, timeout, headers=None):
    """Send once it is accepted, retrying only a refused connection, with TLS verification and bounded waiting."""
    if plan.download_file is not None:
        if plan.group_attachment:
            cache = RequestPlan(plan.path.removesuffix("/content") + "/cache",
                                params={"lease": plan.cache_lease} if plan.cache_lease else None)
            return attachment_request(cache, url, max(timeout, TRANSFER_SECONDS), headers)
        attachment = attachment_request(RequestPlan(plan.path.removesuffix("/content")), url, timeout, headers)
        require_object_download_available(attachment)
        task_default = plan.download_file == "" and plan.task_attachment_directory is not None
        if plan.download_file == "":
            if plan.task_attachment_directory is None or attachment.get("size", 0) > TASK_SCRATCH_MAX_BYTES:
                return default_cached_download(plan, url, timeout, headers, attachment)
            try:
                target = checked_path(plan.task_attachment_directory, plan.path.split("/")[-2], attachment["file_name"])
                target.parent.mkdir(parents=True, exist_ok=True)
                plan.download_file = str(unredirected(target))
            except (CacheError, OSError, RuntimeError) as error:
                raise CliError(attachment_text("默认附件路径不安全，请明确指定 --dest"), 2) from error
        reused = reuse_attachment(Path(plan.download_file), attachment)
        if reused is not None:
            return reused
        if task_default:
            cached = copy_cached_task_attachment(plan, url, timeout, headers, attachment)
            if cached is not None:
                return cached
        if attachment.get("storage") == "object":
            link = attachment_request(RequestPlan(plan.path, params={"link": "1"}), url, timeout, headers)
            return download_object_attachment(plan.download_file, link, timeout)
        plan.limit_mib = None if loopback_site(url) else ATTACHMENT_POLICY["max_mib"]
        plan.download_metadata = attachment
    if plan.upload_file:
        object_result = prepare_attachment_upload(plan, url, timeout, headers)
        if object_result is not None:
            return object_result
    return send_prepared_request(plan, url, timeout, headers)


def send_prepared_request(plan, url, timeout, headers):
    """Transfer a prepared body without replaying writes after an uncertain response."""
    content_type = "application/octet-stream" if plan.upload_file is not None else "application/json"
    fields = {"Content-Type": content_type, "Accept": "*/*" if plan.download_file else "application/json, text/plain",
              "User-Agent": f"AI-CoDiscuss-CLI/{VERSION}", **(headers or {})}
    if plan.upload_size is not None:
        fields["Content-Length"] = str(plan.upload_size)
    # A protected instance on this computer is reached only through the handshake; nothing falls back to a plain request.
    key = entry_key(url)
    deadline = time.monotonic() + REFUSED_RETRY_SECONDS
    while True:
        try:
            data = request_data(plan)
            if key:
                response = open_protected(url, plan.method, data, fields, timeout, key)
                with response:
                    return decode_response(response, plan)
            request = Request(url, data=data, method=plan.method, headers=fields)
            opener = build_opener(NoRedirect(), ProxyHandler({})) if loopback_site(url) else build_opener(NoRedirect())
            with opener.open(request, timeout=timeout) as response:
                return decode_response(response, plan)
        except HTTPError as error:
            with error:
                raise http_error(error, plan) from error
        except (URLError, OSError, HTTPException) as error:
            if connection_refused(error) and time.monotonic() < deadline:
                time.sleep(REFUSED_RETRY_INTERVAL)
                continue
            raise CliError(f"网络请求失败: {error}", 3,
                           outcome="unknown" if plan.method == "POST" else "unavailable") from error


def select_fields(value, names):
    """Project explicitly requested fields without expanding additional context."""
    return {name: value[name] for name in names if name in value}


def project_result(value, plan, site):
    """Keep summaries, briefing material, host state, and original text separate."""
    if plan.view == "room_list":
        if plan.title_query is not None:
            query = plan.title_query.strip().casefold()
            folders = {folder["id"]: folder["name"] for folder in value.get("folders", [])}
            return {"rooms": [{"id": room["id"], "title": room["title"], "folder": folders.get(room.get("folder_id"))}
                              for room in value["rooms"] if query in room["title"].casefold()]}
        return {"rooms": [select_fields(room, ROOM_LIST_FIELDS) for room in value["rooms"]]}
    if plan.view in ("overview", "brief", "state"):
        fields = {"overview": OVERVIEW_FIELDS, "brief": BRIEF_FIELDS,
                  "state": ("id", "state_text", "state_until", "host_brief", "answered_turns", "field_notes")}[plan.view]
        result = select_fields(value, fields)
        members = (value.get("free") or {}).get("members")
        if "experts" in result and isinstance(members, list):
            # The stored map says "cli" for everyone (a legacy field); readers get how each member really takes part.
            result["experts"] = {member["name"]: member.get("adapter") or member.get("access") for member in members
                                 if isinstance(member, dict) and member.get("name")}
        if plan.view == "overview":
            if isinstance(result.get("free"), dict):
                result["free"] = overview_free(result["free"])
            result["guidance"] = GUIDANCE.get(value["phase"], "按本次主持或专家职责，结合最新阶段、安排和必要原文决定下一步。")
            result["url"] = f"{site}/r/{value['id']}"
        return result
    if plan.view == "execution_status":
        return execution_status(value)
    if plan.view == "message_list":
        page = fit_message_page(value)
        return {**page, "messages": [inline_attachments(message) for message in page.get("messages", [])]}
    if plan.view == "message":
        return inline_attachments(value)
    if plan.view == "message_receipt" and isinstance(value.get("receipt"), dict):
        # The service's own receipt, the same one API members get (spec #3262 item 4).
        return {**{key: item for key, item in value.items() if key not in ("message", "receipt")},
                "message": value["receipt"], "note": RECEIPT_NOTE}
    if plan.view == "message_receipt" and isinstance(value.get("message"), dict):
        message = value["message"]
        receipt = {**select_fields(message, RECEIPT_FIELDS), "text_chars": len(message.get("text") or ""),
                   "attachments": len(message.get("attachments") or [])}
        return {**{key: item for key, item in value.items() if key != "message"}, "message": receipt, "note": RECEIPT_NOTE}
    return value


# What a request in `execution status` keeps: what to answer and where the boundary is, not the full record.
STATUS_REQUEST_FIELDS = ("id", "status", "purpose", "source_question", "cause_kind", "source_message_id", "session_id",
                         "round", "position", "sequence", "review", "question", "field_notes")


def execution_status(detail):
    """The member's "where am I" answer (B8, spec #3187 section 2), projected from one `execution view` read.

    It names the execution and whether it can still be answered, each request still to answer with its own question
    and reading bound, the member's read cursor and the service's word on this execution's own answer. Anything else
    stays in `execution view`; the projection adds no fact of its own."""
    live = detail.get("status") in ("dispatched", "started")
    requests = []
    for request in detail.get("requests") or []:
        item = select_fields(request, STATUS_REQUEST_FIELDS)
        if request.get("message_id") is not None:
            item["anchor_id"] = request["message_id"]
        bound = request.get("read_until")
        item["read_scope"] = {"request_read_until": bound, "boundary_applied": bound is not None}
        requests.append({key: value for key, value in item.items() if value not in (None, "", [], {})})
    delivery = (detail.get("delivery") or {}).get("last_submission")
    return {"view": "current", "as_of": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "member": detail.get("member"),
            "execution": {"id": detail.get("id"), "status": detail.get("status"), "can_answer": live,
                          "result": detail.get("result") or None},
            "requests": requests, "member_cursor": detail.get("read_until"), "read_after": detail.get("read_until"),
            "delivery": delivery,
            "note": ("截至本快照可继续处理；不代表之后始终可提交" if live
                     else "本执行已结束，不能再用它提交；完整记录见 execution view")}


def overview_free(free):
    """Keep open requests and live or recent executions in brief; finished history stays behind execution view."""
    result = dict(free)
    if isinstance(free.get("requests"), list):
        result["requests"] = [item for item in free["requests"] if item.get("status") not in TERMINAL_STATUSES]
    executions = free.get("executions")
    if isinstance(executions, list):
        recent = len(executions) - RECENT_EXECUTIONS
        result["executions"] = [select_fields(item, EXECUTION_FIELDS) for index, item in enumerate(executions)
                                if index >= recent or item.get("status") not in TERMINAL_STATUSES]
    return result


def inline_attachments(message):
    """A message's attachments without what the message already says (room, message, upload bookkeeping)."""
    if not isinstance(message, dict) or not message.get("attachments"):
        return message
    return {**message, "attachments": [select_fields(item, ATTACHMENT_FIELDS) for item in message["attachments"]]}


def fit_message_page(page):
    """Stop a page at the output budget so no agent tool cuts it silently; the cursor resumes after the last shown.

    A site that applied `max_output_chars` itself says `remaining`; its page is already fitted, with honest previews."""
    if "remaining" in page:
        return page
    messages, used = [], 0
    for message in page.get("messages", []):
        used += len(json.dumps(message, ensure_ascii=False, indent=2))
        if messages and used > LIST_OUTPUT_CHARS:
            break
        messages.append(message)
    if len(messages) == len(page.get("messages", [])):
        return page
    last = messages[-1]["id"]
    return {**page, "messages": messages, "next_after": last, "has_more": True,
            "notice": f"本次输出到上限，只列了 {len(messages)} 条；用 --after {last} 加同样的筛选续读"}


def command_schema(args, registry):
    """Describe available commands and fields from the live argparse registry."""
    name = " ".join(args.command)
    if not name:
        return {"version": VERSION, "commands": {key: item.description for key, item in registry.items()},
                "exit_codes": EXIT_CODES, "site": "--site > DISCUSS_URL > 凭据（--access-file / DISCUSS_ACCESS_FILE / DISCUSS_ACCESS）中的 site；无内置默认站点",
                "output": "默认 JSON；成功 stdout，错误 stderr；无交互提示；只在连接被拒绝时于 10 秒内自动重试"}
    if name not in registry:
        raise CliError(f"未知命令 {name}；运行 discuss schema 查看可用命令")
    parser = registry[name]
    arguments = []
    for action in parser._actions:
        if action.dest == "help":
            continue
        if action.dest == argparse.SUPPRESS:
            continue
        item = {"name": action.dest, "flags": action.option_strings,
                "required": action.required, "help": getattr(action, "host_help", action.help)}
        if hasattr(action, "host_help"):
            item["role"] = "host"
        if action.dest == "actor" and name in ("room create", "room update", "message post",
                                               "turn create", "turn cancel", "state set", "attachment upload", "review advance",
                                               "sequence continue"):
            item["required"] = True
        # Fields a bound task credential fills in are required only without one (B5, K2): say so instead of
        # declaring them plainly required or plainly optional.
        bound = CREDENTIAL_FIELDS.get(action.dest)
        if bound and (action.dest != "execution" or name == "message post"):
            item.update(required=False, required_unless_credential=bool(item["required"] or action.dest == "room"),
                        credential_field=bound)
        if action.dest == "submission_id" and name == "message post":
            item["generated_when_omitted"] = True
        if action.choices is not None:
            item["choices"] = list(action.choices)
        if action.default not in (argparse.SUPPRESS, None):
            item["default"] = action.default
        arguments.append(item)
    groups = [{"one_of": [item.dest for item in group._group_actions], "required": group.required}
              for group in parser._mutually_exclusive_groups]
    return {"command": name, "description": parser.description, "arguments": arguments,
            "exclusive_groups": groups, "scope": "CLI 参数约定；服务端协议见 room protocol"}


def text_output(value):
    """Render readable text while retaining complete message bodies and IDs."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        lines = []
        for key, item in value.items():
            if isinstance(item, (dict, list)):
                lines.append(f"{key}:\n{text_output(item)}")
            else:
                # Indent continuation lines so a multi-line body stays visibly part of its field.
                rendered = str(item if item is not None else '—').replace("\n", "\n  ")
                lines.append(f"{key}: {rendered}")
        return "\n".join(lines)
    if isinstance(value, list):
        return "\n\n".join(text_output(item) for item in value) or "（空）"
    return str(value)


def emit(value, output="json", error=False):
    """Write the stable JSON envelope or human text to the correct stream."""
    stream = sys.stderr if error else sys.stdout
    if output == "json":
        rendered = json.dumps(value, ensure_ascii=False, indent=2)
    else:
        rendered = text_output(value if error else value["data"])
    stream.write(rendered + "\n")
    stream.flush()


def save_access(path, value):
    """Persist private capabilities before sending requests, without printing their content."""
    target = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as stream:
        temporary = Path(stream.name)
        os.chmod(temporary, 0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def prepare_creation_access(args, site, plan):
    """Create or reuse one explicit private credential bundle for a stable creation id."""
    if getattr(args, "operation", "") != "room create":
        return
    if not getattr(args, "access_file", None):
        raise CliError("建房须用 --access-file 指定私有凭据文件路径；首次自动生成，重试沿用同一文件")
    path = Path(args.access_file)
    payload = plan.body
    if path.exists() and not args.submission_id:
        # A retry that omits the ID continues the creation this credential file already recorded.
        payload["submission_id"] = read_object(path).get("submission_id") or payload["submission_id"]
    access = read_object(path) if path.exists() else {"site": site, "room": "", "token": secrets.token_urlsafe(48),
        "submission_id": payload.get("submission_id"), "members": {}}
    if access.get("site") != site or access.get("submission_id") != payload.get("submission_id"):
        raise CliError("建房凭据文件与本次站点或 submission_id 不符")
    experts = payload.setdefault("experts", {name: "cli" for name in PARTICIPANTS[1:]})
    members = []
    for name in experts:
        member = access["members"].setdefault(name, {"token": secrets.token_urlsafe(48)})
        members.append({"name": name, "token": member["token"], "access": "manual"})
    payload["members"] = members
    save_access(path, access)


def finish_creation_access(args, site, plan, value):
    """Save the confirmed room and separate member files; return paths without secrets."""
    if getattr(args, "operation", "") != "room create":
        return {}
    path = Path(args.access_file).resolve()
    access = read_object(path)
    access["room"] = value["id"]
    save_access(path, access)
    paths = {}
    for member in plan.body["members"]:
        member_path = path.with_name(f"{path.stem}.{member['name']}.json")
        save_access(member_path, {"site": site, "room": value["id"], "member": member["name"], "token": member["token"]})
        paths[member["name"]] = str(member_path)
    return {"owner_access_file": str(path), "member_access_files": paths}


def cross_room_read(access, site, method, target):
    """Whether this credential permits a plain read of another room on the same site."""
    group = access.get("window") == "group"
    path = GROUP_RECORD_PATH if group else CROSS_ROOM_READ_PATH
    return (method == "GET" and not (group and access.get("private_chat"))
            and access.get("site", "").rstrip("/") == site and path.fullmatch(target) is not None)


def access_headers(args, site, path, method="GET"):
    """Keep secrets on their bound site and room, except the steward's authorized site-wide dispatch read."""
    access = load_access(args)
    if not access:
        return {}
    expected = f"/api/rooms/{access.get('room', '')}"
    target = urlsplit(path).path
    creation = target == "/api/rooms" and bool(access.get("submission_id"))
    reading = f"/r/{access.get('room', '')}"
    steward_dispatches = (access.get("steward") is True and method == "GET" and target == "/api/dispatches"
                          and getattr(args, "operation", "") == "room dispatches")
    site_search = (method == "GET" and target == "/api/search" and getattr(args, "operation", "") == "search"
                   and access.get("window") != "group")
    room_path = target == expected or target.startswith(expected + "/") or target == reading or target.startswith(reading + "/")
    if access.get("site", "").rstrip("/") != site or not (creation or room_path or steward_dispatches or site_search):
        if cross_room_read(access, site, method, target):
            token = access.get("token")
            if not isinstance(token, str) or not 32 <= len(token) <= 256:
                raise CliError("凭据文件中的 token 无效")
            headers = {READ_ONLY_HEADER: "1", "X-Discussion-Token": token}
            execution = access.get("execution_id")
            if type(execution) is int and 0 < execution < 2**63:
                headers["X-Discussion-Execution"] = str(execution)
            return headers
        raise CliError("凭据文件不属于本次站点和房间")
    token = access.get("token")
    if not isinstance(token, str) or not 32 <= len(token) <= 256:
        raise CliError("凭据文件中的 token 无效")
    headers = {"X-Discussion-Token": token}
    execution = access.get("execution_id")
    if (access.get("window") == "group" or access.get("restricted_group_report")) and method == "GET" and type(execution) is int and 0 < execution < 2**63:
        headers["X-Discussion-Execution"] = str(execution)
    if access.get("restricted_group_report"):
        return headers  # Its standalone session must not replace the Direct messages conversation.
    # A hosting Claude Code or Codex session reports itself on any call, so a manual member can be taken over before it first speaks.
    for variable, client in SESSION_VARIABLES:
        session_id = os.getenv(variable, "").strip()
        if session_id:
            headers.update({"X-Discussion-Session": session_id, "X-Discussion-Session-Client": client})
            break
    return headers


EXTERNAL_PROXY_MARGIN = 30


def check_task_files(args):
    """Validate group private-chat commands and file arguments against the task credential."""
    # Only an access file that already exists is an input here: `room create` names one it is about to write.
    bound = bound_access_path(args)
    path = getattr(args, "access_file", None)
    access = {}
    if bound:
        access = read_bound_access(bound)
    elif path and path != "-" and Path(path).is_file():
        try:
            access = read_object(path)
        except CliError:
            access = {}
    if access.get("window") == "group" and access.get("private_chat") and getattr(args, "operation", "") not in (
            "room view", "message view", "message list", "attachment list", "attachment view"):
        raise CliError(attachment_text("群窗口的私聊只能查看房间、消息和附件信息，不能发言或修改房间。"), 2)
    check_file_scope(args, access.get("file_scope"))


def within(target, roots):
    """Whether a resolved path is one of the folders or lies inside one."""
    return any(target == root or root in target.parents for root in roots)


def file_scope_roots(scope, access):
    """Resolve the roots declared for one kind of file access."""
    return [Path(item).resolve() for item in scope.get(access) or [] if isinstance(item, str) and item]


def scoped_file_path(value):
    """Accept scoped arguments only if they reach their own resolved path."""
    try:
        return unredirected(Path(value).absolute()).resolve()
    except (CacheError, OSError, RuntimeError, ValueError) as error:
        raise CliError("目录权限限制：不允许重定向的路径 / Redirected paths are not allowed in this task", 2) from error


def check_credential_path(target, denied):
    """Keep task credentials out of ordinary CLI file arguments."""
    if target.name.casefold().endswith(".access.json") or within(target, denied):
        raise CliError("目录权限限制：不能将凭据文件用作普通文件参数 / Credential files cannot be used as ordinary file arguments", 2)


def check_file_scope(args, scope):
    """Check the readable and writable roots recorded for members whose commands are restricted."""
    if not isinstance(scope, dict):
        return
    readable = file_scope_roots(scope, "read")
    writable = file_scope_roots(scope, "write")
    allowed_write = file_scope_roots(scope, "allow_write")
    denied_read = file_scope_roots(scope, "deny_read")
    denied_write = file_scope_roots(scope, "deny_write")
    for name, value in vars(args).items():
        if not isinstance(value, str) or name == "access_file":
            continue
        if name == "dest":
            target = scoped_file_path(value)
            check_credential_path(target, denied_read)
            if not within(target, writable) or (within(target, denied_write) and not within(target, allowed_write)):
                raise CliError("目录权限限制：附件只能下载到本次任务获准写入的目录 / "
                               "Attachments can be saved only in directories this task may write", 2)
        elif name.endswith("_file") or name in ("file", "input"):
            if value == "-" and (name != "file" or getattr(args, "resource", None) == "question"):
                continue
            target = scoped_file_path(value)
            check_credential_path(target, denied_read)
            if not within(target, readable):
                raise CliError(f"目录权限限制：{value} 不在本次任务获准读取的目录内 / "
                               f"This task cannot read {value} because it is outside its readable directories", 2)


def task_download_directory(args, access):
    """Find the default download location in the task paired with this execution's credential."""
    source = bound_access_path(args) or getattr(args, "access_file", None)
    execution = access.get("execution_id")
    if not source or type(execution) is not int or execution <= 0:
        return None
    credential = Path(source).resolve()
    if credential.name != f"free-{execution}.access.json":
        return None
    task_file = credential.with_name(f"free-{execution}.task.json")
    if not task_file.exists():
        return None
    task = read_object(task_file)
    if any(task.get(key) != access.get(key) for key in ("execution_id", "room", "member")):
        raise CliError(attachment_text("默认附件路径不安全，请明确指定 --dest"), 2)
    folder = task.get("scratch_directory") or task.get("draft_directory")
    root = Path(folder) if isinstance(folder, str) and folder else None
    scope = access.get("file_scope")
    try:
        if not root or not root.is_absolute() or not unredirected(root).is_dir():
            raise CacheError("默认附件路径不安全，请明确指定 --dest")
        destination = unredirected(root / "attachments")
        if isinstance(scope, dict) and (not within(destination, file_scope_roots(scope, "write"))
                                       or within(destination, file_scope_roots(scope, "deny_write"))):
            raise CacheError("默认附件路径不安全，请明确指定 --dest")
    except (CacheError, OSError, RuntimeError) as error:
        raise CliError(attachment_text("默认附件路径不安全，请明确指定 --dest"), 2) from error
    return destination


def external_send(plan, access, timeout, mirror=None):
    """Send a room request of an external task through this computer's own entry (runner/external_client.mjs).

    The task's access file names only the invitation record; the member credential and the signing key stay with the
    local service, which signs, encrypts and relays the request to the inviting computer.
    """
    if plan.upload_file is not None or plan.download_file is not None:
        raise CliError(attachment_text("外部成员不支持上传或下载附件"), 2)
    path = plan.path + ("?" + urlencode(plan.params) if plan.params else "")
    request = {"access": {"transport": "external", "record": access.get("record"), "room": access.get("room")},
               "method": plan.method, "path": path, "body": plan.body}
    if mirror is not None:
        request["mirror"] = mirror
    command = [os.getenv("CODISCUSS_NODE") or "node", str(Path(__file__).with_name("codiscuss.mjs")), "external-proxy"]
    try:
        completed = subprocess.run(command, input=json.dumps(request, ensure_ascii=False), capture_output=True, text=True,
                                   encoding="utf-8", timeout=timeout + EXTERNAL_PROXY_MARGIN, check=False)
        answer = json.loads(completed.stdout.strip().splitlines()[-1])
        status, body = int(answer["status"]), answer.get("body")
    except (OSError, subprocess.SubprocessError, ValueError, IndexError, KeyError, TypeError) as error:
        raise CliError(f"本机外部成员入口不可用: {error}", 3,
                       outcome="unknown" if plan.method == "POST" else "unavailable") from error
    if status >= 400:
        message = body.get("error") if isinstance(body, dict) else None
        uncertain = mirror is None and plan.method == "POST" and status >= 500
        raise CliError(str(message or f"HTTP {status}"), 1 if status < 500 else 3, http_status=status,
                       outcome="unknown" if uncertain else ("unavailable" if status >= 500 else "rejected"))
    if plan.path.startswith("/r/") and plan.method == "GET" and isinstance(body, str):
        return body
    if not isinstance(body, dict):
        raise CliError("响应不是预期的 UTF-8 / JSON 内容", 3, outcome="unknown" if plan.method == "POST" else "unavailable")
    return body


def preview_body(value):
    """Keep private capability material out of offline request previews."""
    if isinstance(value, dict):
        return {key: "[redacted]" if key in ("token", "execution_token", "control_hash", "token_hash") else preview_body(item)
                for key, item in value.items()}
    if isinstance(value, list):
        return [preview_body(item) for item in value]
    return value


def attachment_destination_preview(args, plan):
    """Show the default directory without fetching the attachment metadata."""
    if plan.download_file is None:
        return {}
    if plan.download_file:
        return {"destination": plan.download_file}
    access = load_access(args)
    root = (Path("attachment-views") / access["room"] / str(access.get("execution_id") or "<execution>")
            if is_group_attachment_download(args, access) else task_download_directory(args, access) or Path("attachment-cache"))
    return {"destination": str(root / plan.path.split("/")[-2] / "<原文件名>")}


def is_group_attachment_download(args, access):
    """Group turns and reads of a delegated task's source group use the service's read-only projection."""
    return access.get("window") == "group" or (
        bool(access.get("moss_source_window")) and access["moss_source_window"] == args.room)


def run(args, registry):
    """Execute a parsed command, with schema and previews remaining offline."""
    if args.resource == "schema":
        return {"ok": True, "data": command_schema(args, registry)}
    check_task_files(args)
    plan = build_plan(args)
    site = resolve_site(args)
    timeout = getattr(args, "timeout", DEFAULT_TIMEOUT)
    if not math.isfinite(timeout) or timeout <= 0:
        raise CliError("--timeout 必须为有限正数")
    url = site + plan.path
    if plan.params:
        url += "?" + urlencode(plan.params)
    meta = {"site": site, "method": plan.method, "path": plan.path}
    if getattr(args, "dry_run", False):
        return {"ok": True, "data": {"method": plan.method, "url": url, "body": preview_body(plan.body),
                                   **({"file": plan.upload_file} if plan.upload_file else {}),
                                   **attachment_destination_preview(args, plan)},
                "meta": {**meta, "dry_run": True, "validation": "仅本地参数；未验证房间、身份或服务端状态"}}
    if plan.recovered_answer is not None:
        return {"ok": True, "data": plan.recovered_answer, "meta": meta}
    try:
        prepare_creation_access(args, site, plan)
        # A member started outside the service's environment learns its instance's key file from the task's access file.
        access = load_access(args)
        plan.cache_lease = access.get("attachment_cache_lease")
        plan.attachment_directory = access.get("attachment_directory")
        plan.group_attachment = plan.download_file is not None and is_group_attachment_download(args, access)
        if plan.group_attachment and plan.download_file:
            raise CliError(attachment_text("群附件下载到执行的只读缓存，不支持 --dest"), 2)
        if plan.download_file == "" and not plan.group_attachment and access.get("transport") != "external":
            plan.task_attachment_directory = task_download_directory(args, access)
        plan.attachment_read_scope = access.get("file_scope")
        key_file = access.get("entry_key_file")
        if isinstance(key_file, str) and key_file and not os.getenv(ENTRY_KEY_VARIABLE):
            os.environ[ENTRY_KEY_VARIABLE] = key_file
            port = access.get("entry_port")
            if type(port) is int and 0 < port <= 65535:
                os.environ[ENTRY_PORT_VARIABLE] = str(port)
        if access.get("transport") == "external":
            # The member-scope routes answer in their own shape (子Task1 CONTRACT §3); it is passed on as is.
            result = external_send(plan, access, timeout)
        else:
            headers = access_headers(args, site, plan.path, plan.method)
            if getattr(args, "operation", "") == "room read" and plan.body["message_id"] is None:
                reading = RequestPlan(plan.path)
                snapshot = send_request(reading, url, timeout, headers) if headers else send_request(reading, url, timeout)
                plan.body["message_id"] = snapshot["message_id"]
            value = send_request(plan, url, timeout, headers) if headers else send_request(plan, url, timeout)
            result = project_result(value, plan, site)
        if getattr(args, "operation", "") == "room create":
            result.update(finish_creation_access(args, site, plan, value))
    except CliError as error:
        error.details.update(meta)
        if plan.method == "POST":
            error.details["submission_id"] = (plan.body or plan.params or {}).get("submission_id")
            error.details["hint"] = "未自动重试。创建结果未知时用对应 list --submission-id 查询；确认需要重试才沿用原编号和原始内容。"
        raise
    except (KeyError, TypeError) as error:
        raise CliError("响应结构与 CLI 不兼容，请用 api 命令检查服务版本", 3,
                       **meta, outcome="unknown" if plan.method == "POST" else "unavailable") from error
    return {"ok": True, "data": result, "meta": meta}


def main(argv=None):
    """Run the CLI without prompts; return documented process exit codes."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = None
    try:
        parser, registry = build_parser(prog=os.getenv("DISCUSS_CLI_NAME", "discuss"))
        args = parser.parse_args(argv)
        emit(run(args, registry), getattr(args, "output", "json"))
        return 0
    except CliError as error:
        output = getattr(args, "output", "json")
        emit({"ok": False, "error": {"message": str(error), "exit_code": error.code, **error.details}},
             output, error=True)
        return error.code
    except (ValueError, UnicodeError, OSError) as error:
        emit({"ok": False, "error": {"message": str(error), "exit_code": 2}}, error=True)
        return 2
    except KeyboardInterrupt:
        emit({"ok": False, "error": {"message": "已中断；若正在写入，请先读取记录核对结果。",
                                      "exit_code": 130, "outcome": "unknown"}}, error=True)
        return 130


if __name__ == "__main__":
    sys.exit(main())
