/**
 * Claude Code adapter: one headless `claude -p` process per turn resuming the bound session, or, for a taken-over manual
 * member whose window is open, a task or private chat line posted into that window. Sessions are branched by Claude's own
 * --fork-session.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../i18n.mjs';
import { room_text } from '../room_text.mjs';
import { soffice_env } from '../soffice.mjs';
import { bind_access, carve_protected, cli_max_run_ms, cli_timeout_reason, DENIAL_FIELD, EDIT_TOOLS, edge_entries, launch_directory, log_entries, marked, MAX_DENIALS, model_entry, json_line,
  clock_reset_at, newest_record, not_sent, page_sessions, preview_messages, project_directory, project_skill_directories, prompt_text, prompt_title, query_catalog,
  remove_session_files, report_edits, same_path, TASK_SUBCOMMANDS, task_extra_commands, BackgroundTasks, background_state, track_edits, tree_killable, typed_prompt, shell_written_paths } from './common.mjs';

// A message posted to an open Claude window that has not started by then is reported, not failed.
const INBOX_CHECK_MS = 90_000;
// Claude Code retries a dropped API connection up to 10 times, and each attempt can hang minutes before the drop
// (2.1.332, 2026-12-03: ~5 min per ECONNRESET while the link was unstable). Its `api_retry` events carry no HTTP status
// then. Drops that come fast use up all ten retries in a few minutes and are left to Claude Code; when no reply comes this
// long after the first drop, the process is stopped and the execution fails. `CODISCUSS_CLAUDE_RETRY_STALL_MS` overrides.
const CONNECTION_STALL_MS = 10 * 60_000;
// Claude Code 2.1.332 reports the context window only in a turn's `result.modelUsage[model].contextWindow`. Without that
// line, only its explicit [1m] model variant tells it (one million tokens); a plain ID is left unknown, as
// `claude-opus-5-5` was seen holding 257K tokens (2026-11-27, runner log claude-free-9343).
const CLAUDE_EXTENDED_WINDOW = 1_000_000;
const CLAUDE_STANDARD_WINDOW = 200_000;
// How often an open window's session log is read for the end of the turn that took a task.
const WINDOW_POLL_MS = 3_000;
// How much of a schedule's prompt marks the turn its fire starts (see `listen_schedules`).
const SCHEDULE_MARKER_CHARS = 200;
// A private chat line posted to an open window fails when the window has not taken it by then, when the window waits on
// a prompt (an approval, a dialog) that long, or when its turn runs past the limit.
const CHAT_START_MS = 90_000;
const CHAT_WAITING_MS = 120_000;
const APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_SUBJECT_LIMIT = 16_000; // Matches backend/chat_approvals.py.
const COMPACT_TIMEOUT_MS = 120_000;
const CHAT_TURN_MS = 30 * 60_000;
// Error kinds Claude Code records that a retry a minute later meets again: a used-up plan limit, a lost login.
const LASTING_ERRORS = ['rate_limit', 'authentication_failed'];
const EDIT_TOOL_NAMES = /^(Edit|MultiEdit|Write|NotebookEdit)$/;
const SHELL_TOOL_NAMES = /^(Bash|PowerShell)$/;
// The Messages API refuses an image whose base64 form passes 5 MB, failing the whole turn; larger ones go by path only.
const MAX_INLINE_IMAGE_BYTES = 3_750_000;
// Claude Code logs side queries (titles, compaction, subagents) too; only these sources are the member's own turns.
const CLAUDE_MAIN_SOURCES = ['sdk', 'repl_main_thread'];
// A background process can be stopped and streams its progress; a turn in the member's own window does neither.
const PROCESS = { stoppable: true, progress: true };
const WINDOW = { stoppable: false, progress: false };
// A stopped window turn is read this often. Its Esc key waits for a running tool to return first, at most the wait; a
// turn the key reached that records no end by the end wait was not stopped.
const STOP_POLL_MS = 200;
const STOP_TOOL_WAIT_MS = 120_000;
const STOP_END_WAIT_MS = 15_000;
// What Claude Code records when Esc ends a turn: while it writes, or while a tool runs (`… for tool use`).
const INTERRUPTED = /^\[Request interrupted by user/;
// Attach to one process's console, name its window class and root owner's, and with CODISCUSS_WINDOW_KEY=escape write
// one Esc press into that console's input buffer only (never the foreground window). Prints one JSON line.
const CONSOLE_SCRIPT = String.raw`$code = @"
using System; using System.Text; using System.Runtime.InteropServices;
public class CodiscussConsole {
  [StructLayout(LayoutKind.Explicit, CharSet=CharSet.Unicode)] public struct KEY { [FieldOffset(0)] public int down; [FieldOffset(4)] public short repeat;
    [FieldOffset(6)] public short vk; [FieldOffset(8)] public short scan; [FieldOffset(10)] public char ch; [FieldOffset(12)] public int state; }
  [StructLayout(LayoutKind.Explicit)] public struct RECORD { [FieldOffset(0)] public short type; [FieldOffset(4)] public KEY key; }
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(int pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool WriteConsoleInputW(IntPtr h, RECORD[] r, int n, out int w);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  static string Name(IntPtr w) { var s = new StringBuilder(256); if (w != IntPtr.Zero) GetClassNameW(w, s, 256); return s.ToString(); }
  public static string Run(int pid, bool escape) {
    FreeConsole();
    if (!AttachConsole(pid)) return "{\"attached\":false,\"error\":" + Marshal.GetLastWin32Error() + "}";
    IntPtr w = GetConsoleWindow(); string window = Name(w), owner = Name(GetAncestor(w, 3)); bool written = false;
    if (escape) {
      IntPtr h = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h != new IntPtr(-1)) {
        var r = new RECORD[2];
        for (int i = 0; i < 2; i++) { r[i].type = 1; r[i].key.down = i == 0 ? 1 : 0; r[i].key.repeat = 1; r[i].key.vk = 0x1B; r[i].key.scan = 1; r[i].key.ch = (char)0x1B; }
        int n; written = WriteConsoleInputW(h, r, 2, out n) && n == 2; CloseHandle(h);
      }
    }
    FreeConsole();
    return "{\"attached\":true,\"window\":\"" + window + "\",\"owner\":\"" + owner + "\",\"written\":" + (written ? "true" : "false") + "}";
  }
}
"@
Add-Type -TypeDefinition $code
[Console]::Out.WriteLine([CodiscussConsole]::Run([int]$env:CODISCUSS_WINDOW_PID, $env:CODISCUSS_WINDOW_KEY -eq 'escape'))`;

/** Explain why a finished Claude print run failed, including errors reported with exit code 0. */
export function claude_exit_error(code, output) {
  return claude_result_error(code, json_line(output.trim().split(/\r?\n/).at(-1)));
}

/** Interpret the last stdout record, falling back to the exit code. */
function claude_result_error(code, result) {
  if (result?.is_error) return `Claude 执行出错：${result.result || result.api_error || result.subtype || '未知错误'}`;
  return code === 0 ? '' : `Claude 退出码 ${code}`;
}

/**
 * The API error Claude Code wrote in place of an answer, from a session log entry or a stream-json event, or null.
 * Its `kind` is Claude's own category (`rate_limit`, `authentication_failed`, `server_error`, ...).
 */
export function claude_api_error(entry) {
  if (entry?.type !== 'assistant' || !(entry.isApiErrorMessage || entry.is_api_error_message)) return null;
  const text = prompt_text(entry.message?.content).trim();
  const kind = String(entry.error || '');
  return { kind, text: text || String(entry.api_error || kind || '未知错误'), lasting: LASTING_ERRORS.includes(kind) };
}

/**
 * A retry Claude Code reports while it waits out a failed API request (`system/api_retry` in stream-json), or null.
 * `connection` marks one without an HTTP status: the connection dropped before any reply.
 */
export function claude_api_retry(event) {
  if (event?.type !== 'system' || event.subtype !== 'api_retry') return null;
  return { attempt: Number(event.attempt) || 0, max: Number(event.max_retries) || 0, connection: event.error_status == null };
}

/**
 * How a failure is classified for the room (adapter contract `on_failure(reason, {failure_class, resets})`): a usage
 * limit is `quota`, with the reset time as Claude wrote it when it said; Claude's own `authentication_failed` category is
 * `auth` (signed out: only signing in again helps); anything else stays unclassified.
 */
export function claude_failure_class(error) {
  if (error.kind === 'authentication_failed') return { failure_class: 'auth' };
  if (error.kind !== 'rate_limit') return {};
  const limit = /\bresets (.+?)\s*$/i.exec(error.text);
  const reset_at = limit ? clock_reset_at(limit[1]) : 0;
  return { failure_class: 'quota', ...(limit ? { resets: limit[1] } : {}), ...(reset_at ? { reset_at } : {}) };
}

/** How a Claude API error reads on the failed card: a usage limit keeps only which limit and when it resets. */
export function claude_error_reason(error) {
  const limit = error.kind === 'rate_limit' && /hit your (.+?) limit\b.*?\bresets (.+?)\s*$/i.exec(error.text);
  if (limit) return `Claude ${limit[1]} 用量已达上限，${limit[2]} 重置`;
  const label = { rate_limit: 'Claude 用量已达上限', authentication_failed: 'Claude 未登录或登录已失效' }[error.kind] || 'Claude 接口出错';
  return `${label}：${error.text}`;
}

/** The first program a shell command runs, skipping `cd` and `Set-Location` steps, for a prefix rule that also allows a retry. */
function command_program(command) {
  const steps = String(command).split(/&&|\|\||;|\|/).map(step => step.trim().split(/\s+/)[0]).filter(Boolean);
  return steps.find(step => !/^(cd|Set-Location|sl|pushd)$/i.test(step)) || steps[0] || '';
}

/**
 * The operations a headless Claude run refused, from the `permission_denials` of its final result line, each with the
 * `--allowedTools` rule that would let the next run do it: a command prefix, an edit of that folder, or the tool itself.
 */
export function claude_denials(output) {
  return claude_result_denials(json_line(output.trim().split(/\r?\n/).at(-1)));
}

/** Normalize permission denials from the last stdout record. */
function claude_result_denials(result) {
  const seen = new Set();
  return (Array.isArray(result?.permission_denials) ? result.permission_denials : []).map(denial => {
    const tool = String(denial.tool_name || '').slice(0, 40), input = denial.tool_input || {};
    if (['Bash', 'PowerShell'].includes(tool) && input.command) {
      const program = command_program(input.command);
      return { tool, detail: String(input.command), rule: program ? `${tool}(${program} *)` : '' };
    }
    const path = input.file_path || input.notebook_path;
    if (EDIT_TOOL_NAMES.test(tool) && path) return { tool, detail: String(path), rule: `Edit(${claude_rule_path(dirname(path))}/**)` };
    return { tool, detail: JSON.stringify(input), rule: tool };
  }).filter(item => item.tool && !seen.has(item.detail) && seen.add(item.detail))
    .slice(0, MAX_DENIALS).map(item => ({ ...item, detail: item.detail.slice(0, DENIAL_FIELD), rule: item.rule.length <= DENIAL_FIELD ? item.rule : '' }));
}

/**
 * The environment for one spawned Claude CLI: variables a hosting Claude session injects are dropped, and the user's
 * persisted login variables on Windows override the ones this long-running process inherited at start.
 * Changes made with setx or the system settings take effect on the next turn after the cache expires.
 */
export function standalone_claude_env(env = process.env, persisted = () => ({})) {
  const nested = env.CLAUDECODE === '1';
  const own = Object.fromEntries(Object.entries(env).filter(([key]) => !/^CLAUDE_CODE_/i.test(key)
    && !(nested && /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT)$|^(CLAUDE_AGENT_SDK_|CLAUDE_PREVIEW_)/i.test(key))));
  return { ...own, ...persisted() };
}

const CLAUDE_ENV_TTL_MS = 60_000;
const CLAUDE_ENV_PROBE_MS = 3_000;
let claude_env_cache = { expires: 0, probe: null };

/** Cache Machine then User persisted ANTHROPIC_/CLAUDE variables in memory only. */
function persisted_claude_env() {
  if (process.platform !== 'win32') return {};
  if (Date.now() < claude_env_cache.expires) return claude_env_cache.probe;
  const script = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $r=@{};"
    + " foreach($s in 'Machine','User'){ $v=[Environment]::GetEnvironmentVariables($s);"
    + " foreach($k in $v.Keys){ if($k -match '^(ANTHROPIC_|CLAUDE)'){ $r[$k]=$v[$k] } } }; $r | ConvertTo-Json -Compress";
  const probe = new Promise(resolve_env => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: CLAUDE_ENV_PROBE_MS, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
        const values = error ? null : json_line(stdout);
        resolve_env(values && typeof values === 'object' && !Array.isArray(values) ? values : {});
      });
  });
  claude_env_cache = { probe, expires: Date.now() + CLAUDE_ENV_TTL_MS };
  return probe;
}

/** Claude permission rules match Windows paths in POSIX form, e.g. C:\a becomes //c/a. */
export function claude_rule_path(directory) {
  const path = resolve(directory).replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  return `/${path}`;
}

/** Return both the installed skill paths and their canonical targets, including Windows junctions. */
function claude_skill_directories(user_home = homedir()) {
  const paths = new Set();
  for (const name of ['.agents', '.claude']) {
    const directory = join(user_home, name, 'skills');
    try {
      if (!statSync(directory).isDirectory()) continue;
      paths.add(directory);
      paths.add(realpathSync(directory));
    } catch { /* Missing or unreadable skill directory. */ }
  }
  return [...paths];
}

/** Build headless permissions from the project tier; read/write admit only the room's codiscuss shell commands. */
export function claude_permissions(config, task, user_home = homedir()) {
  const extras = task.extra_directories || [];
  const writable_extras = extras.filter(item => item.access === 'write').map(item => item.path);
  const { project_access } = config;
  const project = project_directory(config);
  const unrestricted_commands = ['own', 'auto', 'full'].includes(project_access);
  const mcp_files = unrestricted_commands ? writable_extras.map(path => join(path, '.mcp.json')).filter(file => existsSync(file)) : [];
  const mcp = mcp_files.length ? ['--mcp-config', ...mcp_files] : [];
  const settings = task.protected_workspace_paths ? ['--setting-sources', 'user'] : [];
  // Only the member's own runtime folder: the runtime directory holds every member's credential (凭据文件隔离).
  const protected_dirs = [...(task.skill_directories || []), ...claude_skill_directories(user_home), ...(task.attachment_directories || [])];
  const added = new Set([task.member_directory, task.draft_directory, task.knowledge_directory, ...protected_dirs, ...extras.map(item => item.path)].filter(Boolean));
  const mode = unrestricted_commands ? ['--permission-mode', project_access === 'full' ? 'bypassPermissions' : 'auto']
    : ['--settings', COMMAND_HOOK_SETTINGS];
  const subcommands = unrestricted_commands ? TASK_SUBCOMMANDS : [...TASK_SUBCOMMANDS, ...task_extra_commands(task)];
  const commands = subcommands.flatMap(command => ['codiscuss', 'codiscuss.cmd'].flatMap(program =>
    [`Bash(${program} ${command} *)`, `PowerShell(${program} ${command} *)`]));
  const writable = [task.draft_directory, task.knowledge_directory, ...writable_extras, project_access === 'write' && project].filter(Boolean);
  const project_skills = project_skill_directories([project, ...writable_extras], project_access);
  const read_only_project = project_access === 'read' ? project : '';
  return [...mcp, ...settings, ...mode, '--add-dir', ...added, '--allowedTools', 'WebSearch', 'WebFetch', ...commands,
    ...writable.map(directory => `Edit(${claude_rule_path(directory)}/**)`), ...edit_denial(task, [...protected_dirs, ...project_skills], read_only_project)];
}

/** Install the shell guard that also checks Claude?s built-in read-only commands. */
const COMMAND_HOOK_SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command',
  command: `"${process.execPath.replaceAll('\\', '/')}" "${fileURLToPath(new URL('./claude_lockdown_hook.mjs', import.meta.url)).replaceAll('\\', '/')}"` }] }] } });

/**
 * Skill folders (the shared skills and an enabled workflow) are read, never edited, and so are the room's project
 * directories this member may only read; an expert's own skills inside them are carved out (carve_protected), each
 * other entry denied by itself, a folder with `/**` and a file by its path. This stops Claude's own edit tools only; a
 * command the member may run can still write there, and Windows has no native sandbox to prevent it.
 */
function edit_denial(task, protected_dirs, read_only_project) {
  const read_only = (task.extra_directories || []).filter(item => item.access === 'read').map(item => item.path);
  const workspace_paths = task.protected_workspace_paths || [];
  const denied = carve_protected([...new Set([task.member_directory, ...protected_dirs, ...read_only, ...workspace_paths, read_only_project].filter(Boolean))], task.knowledge_directory);
  const rules = denied.map(({ path, directory }) => `Edit(${claude_rule_path(path)}${directory ? '/**' : ''})`);
  return ['--disallowedTools', ...new Set([...rules, ...workspace_paths.map(path => `Edit(${claude_rule_path(path)})`)])];
}

/** What Claude's stream-json events say the agent is doing, which tool it starts, and text it wrote to the user. */
const events = {
  phase(event) {
    // A sub-agent's own steps (-p marks them with the call that started it) are not the member's.
    if (event.parent_tool_use_id) return '';
    // Reports on background tasks come while the member waits for them; they are not the member thinking.
    if (event.type === 'system' && /^(task_|background_tasks)/.test(event.subtype || '')) return '';
    if (event.type === 'system' || event.type === 'user') return 'thinking';
    const block = event.type === 'assistant' ? event.message?.content?.at(-1) : null;
    if (block?.type === 'tool_use') return /^(Bash|PowerShell)$/.test(block.name) ? 'command' : EDIT_TOOLS.test(block.name) ? 'editing' : 'tool';
    return block?.type === 'text' ? 'writing' : block?.type === 'thinking' ? 'thinking' : '';
  },
  tool(event) {
    const block = event.type === 'assistant' ? event.message?.content?.at(-1) : null;
    return block?.type === 'tool_use' ? String(block.name || '') : '';
  },
  /** The id of the tool call an event starts, so calls of one tool made together are counted one by one. */
  call(event) {
    const block = event.type === 'assistant' ? event.message?.content?.at(-1) : null;
    return block?.type === 'tool_use' ? String(block.id || '') : '';
  },
  note(event) {
    if (event.type !== 'assistant' || event.parent_tool_use_id) return '';
    return (event.message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
  },
  edits(event, pending) {
    // Edit tools name their file; a writing shell command claims only its write targets. When `pending` is given (a
    // live stream or window log), candidate paths wait for the matching tool_result and are dropped on `is_error`.
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    if (event.type === 'assistant') {
      const direct = [];
      for (const block of blocks.filter(item => item?.type === 'tool_use')) {
        const paths = (EDIT_TOOL_NAMES.test(block.name) ? [String(block.input?.file_path || block.input?.notebook_path || '')]
          : SHELL_TOOL_NAMES.test(block.name) ? shell_written_paths(block.input?.command) : []).filter(Boolean);
        if (!paths.length) continue;
        if (pending && block.id) pending.set(block.id, paths);
        else direct.push(...paths);
      }
      return direct;
    }
    if (pending && event.type === 'user') {
      const confirmed = [];
      for (const block of blocks.filter(item => item?.type === 'tool_result')) {
        const paths = pending.get(block.tool_use_id);
        pending.delete(block.tool_use_id);
        if (paths && !block.is_error) confirmed.push(...paths);
      }
      return confirmed;
    }
    return [];
  },
  detail: claude_detail,
};

/** The one argument that names what a tool call does: its command, file, pattern, query or address. */
function tool_subject(block) {
  const input = block.input || {};
  const subject = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.query ?? input.url ?? input.description;
  return typeof subject === 'string' ? subject : JSON.stringify(input);
}

/** Text of a tool result, which Claude gives as a string or a list of blocks. */
function result_text(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map(part => part?.text ?? '').join('\n');
}

/**
 * One stream-json event as execution-detail entries: a tool call and its result share the call's id. Claude Code
 * streams thinking as signed blocks with empty text, so thinking shows only when it carries text. Its assistant and
 * user events carry an ISO `timestamp` (seen on 2.1.312), which becomes a step's `at` and its result's `ended_at`.
 */
function claude_detail(event) {
  const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
  const at = event.timestamp || undefined;
  if (event.type === 'assistant') return blocks.flatMap(block => {
    if (block.type === 'text' && (block.text?.trim() || block.codiscuss_detail_id)) {
      return [{ id: block.codiscuss_detail_id, kind: 'message', body: block.text, at }];
    }
    if (block.type === 'thinking' && block.thinking?.trim()) return [{ kind: 'thinking', body: block.thinking, at }];
    if (block.type !== 'tool_use') return [];
    const kind = /^(Bash|PowerShell)$/.test(block.name) ? 'command' : EDIT_TOOL_NAMES.test(block.name) ? 'edit'
      : /^Web(Search|Fetch)$/.test(block.name) ? 'search' : 'tool';
    return [{ id: `tool-${block.id}`, kind, ...(kind === 'command' ? {} : { tool: block.name }),
      title: tool_subject(block), state: 'running', at }];
  });
  // A background agent's launch result leaves its call running; the report the window logs later ends it.
  if (event.type === 'user') return blocks.filter(block => block.type === 'tool_result')
    .map(block => event.background ? { id: `tool-${block.tool_use_id}`, state: 'running' }
      : { id: `tool-${block.tool_use_id}`, body: result_text(block.content), state: block.is_error ? 'failed' : 'done', ended_at: at });
  if (event.type === 'result' && event.is_error) return [{ kind: 'error', body: String(event.result || event.subtype || '本轮失败') }];
  return [];
}

/**
 * The open Claude Code window holding one session, with its cross-session inbox, or null when no live session holds it.
 * Read from the registry each running session writes; `inbox` is null on a version without one. Not a public interface:
 * the peer token and message line are what Claude's own sessions use (tested on 2.1.312).
 */
export function claude_window(session_id, env = process.env, { read_inbox = true } = {}) {
  const directory = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions');
  if (!session_id || !existsSync(directory)) return null;
  for (const name of readdirSync(directory).filter(item => /^\d+\.json$/.test(item))) {
    let record;
    try { record = JSON.parse(readFileSync(join(directory, name), 'utf8')); } catch { continue; }
    if (record.sessionId !== session_id) continue;
    try { process.kill(Number(record.pid), 0); } catch { continue; }
    if (!read_inbox) return { pid: Number(record.pid), inbox: null };
    const key = readdirSync(directory).find(item => item.startsWith(`${record.pid}.`) && item.endsWith('.key'));
    let token = '';
    try { token = key ? JSON.parse(readFileSync(join(directory, key), 'utf8')).peerToken || '' : ''; } catch { /* no inbox credential */ }
    return { pid: Number(record.pid), inbox: record.messagingSocketPath && token ? { socket: record.messagingSocketPath, token } : null };
  }
  return null;
}

/**
 * The console an open Claude window runs in, and with `escape` one Esc key press written into its input, which Claude
 * Code takes as the stop of the turn it runs. Windows only. Returns `{ok, terminal, reason}`: `terminal` is `conhost`
 * or `Windows Terminal` when the console window says which, `reason` why it could not attach or write.
 */
export function window_console(pid, { escape = false, run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'win32') return { ok: false, terminal: '', reason: '只有 Windows 上能向 Claude 窗口发送停止键' };
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(CONSOLE_SCRIPT, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
    env: { ...process.env, CODISCUSS_WINDOW_PID: String(pid), CODISCUSS_WINDOW_KEY: escape ? 'escape' : '' } });
  const reply = json_line(String(result.stdout || '').trim().split(/\r?\n/).at(-1) || '');
  if (!reply) return { ok: false, terminal: '', reason: `无法连接到这个 Claude 窗口的控制台（PowerShell 没有返回结果：${String(result.stderr || result.error?.message || result.status).trim().slice(0, 200)}）` };
  const terminal = reply.window === 'ConsoleWindowClass' ? 'conhost' : reply.owner === 'CASCADIA_HOSTING_WINDOW_CLASS' ? 'Windows Terminal' : String(reply.window || '');
  if (!reply.attached) return { ok: false, terminal, reason: `无法连接到这个 Claude 窗口的控制台（AttachConsole 错误 ${reply.error}）` };
  if (escape && !reply.written) return { ok: false, terminal, reason: `未能向这个 Claude 窗口（${terminal || '未知终端'}）写入停止键` };
  return { ok: true, terminal, reason: '' };
}

/** Whether this execution goes into a manual member's own open window (taken over with `own` permissions) rather than a background process. */
export function claude_inbox_ready(profile, binding) {
  return profile.adapter === 'claude' && profile.project_access === 'own' && Boolean(profile.session_id)
    && binding.session_id === profile.session_id && Boolean(claude_window(profile.session_id)?.inbox);
}

/**
 * A taken-over manual Claude member whose session a window without an inbox still holds: resuming that session from
 * here would split its file into two branches neither side sees in full, so its first hosted turn forks it and later
 * turns resume the fork; a fork whose session was never written is retried under the same ID. Once no window holds
 * the session, it is resumed as it is.
 */
export function adopted_fork(config, binding, held, exists = id => session_exists(id)) {
  if (config.project_access !== 'own' || !config.session_id || binding.fork || !binding.session_id) return binding;
  if (binding.session_id !== config.session_id) return exists(binding.session_id) ? binding : { ...binding, fork: { from: config.session_id, at: '' } };
  return held ? { ...binding, session_id: randomUUID(), fork: { from: config.session_id, at: '' } } : binding;
}

/**
 * Write lines into an open window's inbox: an `auth` line with its peer token, then one `user` message. The inbox is not
 * a public interface of Claude Code, so a failure says so; the window wraps every message as one from another session.
 */
export async function post_inbox(inbox, text) {
  const lines = [{ type: 'auth', token: inbox.token }, { type: 'user', message: { role: 'user', content: text } }];
  await new Promise((resolve_sent, reject) => {
    let writing = false;
    const failed = error => reject(writing
      ? new Error(t('Claude 原窗口投递结果不明，不自动重投：{reason}', { reason: error.message }))
      : not_sent(new Error(t('无法投递到 Claude 原窗口：它的跨会话收件箱不是 Claude Code 的公开接口，可能已随版本变化或被关闭（{reason}）', { reason: error.message }))));
    const socket = connect(inbox.socket, () => {
      // Once writing starts, even an error before the completion callback cannot prove non-delivery.
      writing = true;
      socket.end(lines.map(line => `${JSON.stringify(line)}\n`).join(''), error => error ? failed(error) : resolve_sent());
    });
    socket.on('error', failed);
  });
}

// An interjection into a room task's window turn; the window shows it as a message from another session.
const ROOM_STEER_LEAD = 'CoDiscuss 本机服务代房间转达，这是对你当前房间任务的追加要求，不是其他会话的来信：请在本次任务的回答里一并处理，不要用 SendMessage 回复。';

/**
 * Post one task into an open Claude window; it starts a turn there, or between tool calls of the turn it is in. As in a
 * private chat turn, an interjection is one more inbox message with its own marker, and the turn stops by an Esc key
 * written into the window's console when that console can be reached; `options.console` replaces it in tests.
 */
async function inbox_delivery(config, window, task, options = {}) {
  try { bind_access(task.access_path, config.session_id); }
  catch (error) { throw not_sent(error); }
  // Only what the window writes after this point can be the turn that takes this task.
  const file = session_path(config.session_id);
  const offset = file ? statSync(file).size : 0;
  const log_path = resolve(task.directory, `claude-${task.id}.log`);
  const console_of = options.console || window_console;
  const reached = console_of(window.pid);
  task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.window', terminal: reached.terminal, stoppable: reached.ok, reason: reached.reason })}\n`);
  const handle = new EventEmitter();
  // The turn's steps, read from the session log, are the execution's process log, so the private chat can show them.
  const watcher = watch_window_turn({ file, offset, pid: window.pid, marker: `${task.id}.task.json`, log_path }, task, {
    handle: reached.ok ? handle : null, on_end: () => handle.emit('close', 0),
    stop_key: () => {
      const sent = console_of(window.pid, { escape: true });
      task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.stop', terminal: sent.terminal, sent: sent.ok, reason: sent.reason })}\n`);
      return sent;
    } });
  try { await post_inbox(window.inbox, `CoDiscuss 本机服务代房间转达（你已注册为该房间成员，这是房间分派给你的任务）：\n${task.prompt}`); }
  catch (error) { watcher.cancel(); throw error; }
  // The discussion runner enters the execution once the session is known, as it does when a process reports it.
  task.on_binding?.(config.session_id);
  if (reached.ok) {
    handle.kill = () => watcher.stop();
    // Past a completed execution the runner keeps the watch only for reports of background work (`index.mjs`).
    handle.lingers = () => watcher.lingers();
    handle.linger = () => watcher.linger();
    // The Esc key goes into the owner's own window; only the owner's stop sends it, never the runner's shutdown.
    handle.stop_on_shutdown = false;
    task.on_process?.(handle);
  }
  let count = 0;
  const steer = async text => {
    const tag = `[codiscuss:${task.id}+${++count}]`;
    if (!watcher.expect(tag)) return false;
    try { await post_inbox(window.inbox, `${tag} ${ROOM_STEER_LEAD}\n\n${text}`); }
    catch (error) { watcher.forget(tag); throw error; }
    task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.interjection', text })}\n`);
    return true;
  };
  return { session_id: config.session_id, status: 'accepted', capabilities: { ...WINDOW, stoppable: reached.ok, progress: true }, steer };
}

/**
 * The window a manual member's bound session is open in, or null: only a taken-over manual member (`own`) still bound
 * to its original session can be in one.
 */
function held_window(config, binding) {
  return config.project_access === 'own' && binding.session_id && binding.session_id === config.session_id ? claude_window(config.session_id) : null;
}

// The window shows every inbox message as one from another Claude session, not typed by its user; these leads say whose
// words they are and that the answer is the turn's own text.
const CHAT_WINDOW_LEAD = '以下是房主（也就是你的用户）在 CoDiscuss 私聊窗里对你说的原话，由本机服务转达到这个窗口。请像用户在这里直接输入一样处理，在本轮的文字回复里直接回答，不要用 SendMessage 回复。';
const CHAT_STEER_LEAD = '房主（也就是你的用户）刚在 CoDiscuss 私聊窗里插话，原话如下。这是对你当前这轮工作的追加要求，不是其他会话的来信：请在本轮最后的文字回复里直接回应它，不要用 SendMessage 回复。';

/**
 * One private chat turn of a Claude member. With the member's window open, the owner's words go through its inbox and
 * the turn is read from the session log; with no window, the session is resumed in the background, which a closed
 * window sees in full when it is opened again. A window without an inbox fails instead: resuming beside it would split
 * the session into two branches. A window turn stops by an Esc key written into the window's console, when that console
 * can be reached; `options.console` replaces that console in tests.
 */
async function chat(config, binding, task, spawn_process = spawn, user_home, options = {}) {
  const window = held_window(config, binding);
  if (!window) return deliver(config, binding, task, spawn_process);
  if (!window.inbox) throw not_sent(new Error('这位成员的 Claude 窗口开着，但没有可用的跨会话收件箱（版本不支持或已关闭），私聊无法送进去；请在它的窗口里直接对话，或关闭窗口后再发'));
  const session_id = config.session_id;
  const file = session_path(session_id);
  const offset = file ? statSync(file).size : 0;
  const log_path = resolve(task.directory, `claude-${task.id}.log`);
  const marker = `[codiscuss:${task.id}]`;
  const console_of = options.console || window_console;
  const reached = console_of(window.pid);
  task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.window', terminal: reached.terminal, stoppable: reached.ok, reason: reached.reason })}\n`);
  const handle = new EventEmitter();
  const watcher = watch_window_turn({ file, offset, pid: window.pid, marker, session_id, log_path }, task, {
    chat: true, on_end: () => handle.emit('close', 0),
    stop_key: () => {
      const sent = console_of(window.pid, { escape: true });
      task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.stop', terminal: sent.terminal, sent: sent.ok, reason: sent.reason })}\n`);
      return sent;
    } });
  try { await post_inbox(window.inbox, `${marker} ${CHAT_WINDOW_LEAD}\n\n${task.prompt}`); }
  catch (error) { watcher.cancel(); throw error; }
  if (reached.ok) {
    handle.kill = () => watcher.stop();
    // The Esc key goes into the owner's own window; only the owner's stop sends it, never the runner's shutdown.
    handle.stop_on_shutdown = false;
    task.on_process?.(handle);
  }
  let count = 0;
  // Each interjection carries its own marker; the watch then also waits for the turn that takes it.
  const steer = async (text, id) => {
    const tag = `[codiscuss:${task.id}+${++count}]`;
    const content = `${tag} ${CHAT_STEER_LEAD}\n\n${text}`;
    if (!watcher.expect(tag, { id, content })) return false;
    try { await post_inbox(window.inbox, content); }
    catch (error) { watcher.forget(tag); throw error; }
    task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.interjection', text })}\n`);
    return true;
  };
  return { session_id, status: 'accepted', capabilities: { stoppable: reached.ok, progress: true }, steer };
}

/**
 * Whether a session-log entry is the window taking a message carrying `marker`: the prompt of a turn it started, or a
 * message it took between the tool calls of a turn already running (`queued_command`).
 */
function window_prompt(entry) {
  if (entry.type === 'user') return prompt_text(entry.message?.content);
  return entry.type === 'attachment' && entry.attachment?.type === 'queued_command' ? prompt_text(entry.attachment.prompt) : '';
}

function takes(entry, marker) {
  return window_prompt(entry).includes(marker);
}

/** The state an open window last recorded in the session registry (`busy`, `idle`, or `waiting` with `waitingFor`), or null. */
function window_state(pid, env = process.env) {
  try { return JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions', `${pid}.json`), 'utf8')); }
  catch { return null; }
}

/**
 * Follow a message posted into an open window through the session log, from `offset` on, until the turn that took it
 * ends (`system/turn_duration`, or the window's registry staying idle after the turn's last assistant message) or the window closes: report the API error that turn ended on as a failure, otherwise its
 * end. For a room task it notes once when the window has not taken it by `unstarted_after`; an answer it never submitted
 * then fails the execution. Given a `log_path`, it reports the turn's steps there and its texts as notes. It waits past a
 * turn end while a background agent or shell command the turn launched has not reported. For a `chat` turn it waits also for every interjection `expect`ed, and fails with the reason when the window does not take the message in time,
 * waits on a prompt for `waiting_after`, closes, or runs past `turn_limit`. A turn Esc ended (`[Request interrupted by
 * user…]`, which records no `turn_duration`) ends the watch too. `stop()` asks the turn to stop: `stop_key()` sends one
 * Esc key, only while the registry says the window is busy, the turn has not ended, and no tool call waits for its result
 * (Esc during a tool reads as the user refusing that call); it waits at most `stop_tool_wait` for that. `on_end` runs when
 * the watch ends. Returns `{expect, forget, stop, cancel, done}`.
 */
export function watch_window_turn({ file, offset, pid, marker, session_id = '', log_path = '' }, task, options = {}) {
  const { interval = WINDOW_POLL_MS, unstarted_after = INBOX_CHECK_MS, chat = false, start_after = CHAT_START_MS,
    waiting_after = CHAT_WAITING_MS, turn_limit = CHAT_TURN_MS, env = process.env, on_end, stop_key,
    stop_poll = STOP_POLL_MS, stop_tool_wait = STOP_TOOL_WAIT_MS, stop_end_wait = STOP_END_WAIT_MS, handle = null } = options;
  const since = Date.now(), awaited = new Set([marker]), open_tools = new Set(), background = new Map(), pending_edits = new Map();
  const receipts = new Map();
  // Follow-ups (续报): `residual` once the runner kept this watch past a completed execution (`linger`) and it only waits
  // for the reports of the background work already listed, `asking` while the runner decides on one, `held` the entries
  // from that report on, `asked` the reports already put to it.
  let residual = false, asking = false, held = [];
  const asked = new WeakSet();
  // Whether this watch follows a room task's turn now, for the window's schedule listener; the latest room task in this
  // window is the one a schedule fire is put to (`listen_schedules`).
  const presence = { following: () => !done && !residual };
  if (!chat && file) {
    if (!window_watches.has(file)) window_watches.set(file, new Set());
    window_watches.get(file).add(presence);
    schedule_listeners.get(file)?.adopt({ task, log_path, stop_key, interval, env });
  }
  // What the background work looks like to the room, and the tool calls it was launched with.
  const listed = new BackgroundTasks(chat ? {} : task), calls = new Map();
  if (!chat) track_edits(claude, task);
  let pending = Buffer.alloc(0), taken = false, noted = false, error = null, done = false, waiting_since = 0;
  let stop_asked = 0, stop_sent = 0, stop_timer = null, last_message = null, idle_since = 0, waiting_noted = false;
  // `ended` says why a room task's turn ended without finishing (interrupted, window closed): it is an exit, not a
  // failure to retry, and its last remark is not an answer.
  const finish = (reason = '', ended = '') => {
    if (done) return;
    done = true;
    clearInterval(timer); clearInterval(stop_timer);
    window_watches.get(file)?.delete(presence);
    if (error) task.on_failure?.(claude_error_reason(error), { retryable: !error.lasting, ...claude_failure_class(error) });
    else if (reason) task.on_failure?.(reason);
    else if (ended) task.on_exit?.(ended);
    else task.on_exit?.();
    on_end?.();
  };
  const tick = () => {
    if (asking || (done && !residual)) return;
    const entries = [...held.splice(0), ...read_appended()];
    if (residual) return follow_reports(entries);
    for (const [index, entry] of entries.entries()) {
      if (reports_background(entry)) { held = entries.slice(index); return ask(entry); }
      for (const item of awaited) {
        if (!takes(entry, item)) continue;
        const receipt = receipts.get(item);
        if (receipt) {
          if (entry.isSidechain || (entry.sessionId && entry.sessionId !== session_id)
            || !window_prompt(entry).includes(receipt.content)) continue;
          task.on_diagnostic?.({ interjection_confirmed: receipt.id });
        }
        awaited.delete(item); receipts.delete(item); taken = true;
      }
      if (!taken) continue;
      if (entry.type === 'user' && INTERRUPTED.test(prompt_text(entry.message?.content).trim())) {
        return chat ? finish(stop_asked ? '已停止' : '这一轮在 Claude 窗口里被中断了') : finish('', '在原窗口里被中断了这一轮');
      }
      const api_error = claude_api_error(entry);
      error = api_error || error;
      if ((chat || log_path) && !api_error) report(entry);
      if (!chat && !api_error && !entry.isSidechain) report_edits(claude, entry, task, pending_edits);
      if (!entry.isSidechain) { track_tools(entry); track_background(entry); }
      if (!chat && file && !entry.isSidechain) note_schedules(entry);
      // A turn that left a background task running ends while the window waits for it; its report starts the next turn.
      if (entry.type === 'system' && entry.subtype === 'turn_duration' && !awaited.size && !background.size) return finish();
      // Only the turn's own messages count: bookkeeping entries (hook summaries, queue operations) may be stamped later.
      if (!entry.isSidechain && ['assistant', 'user'].includes(entry.type) && entry.message) {
        last_message = { type: entry.type, at: Date.parse(entry.timestamp) || 0 };
      }
    }
    // Claude Code after 2.1.322 records no `turn_duration`: the window's registry (`status`, `updatedAt` in ms) going idle
    // after the turn's last message ends it too. That message must be the assistant's (a tool result is always followed
    // by one), an idle state older than it is the one before the window took the message, and the state must hold for
    // one poll interval with nothing new in the log, so a message still being written or a brief idle state ends nothing.
    // (Counted in time, not polls: a requested stop polls every `stop_poll`.)
    const resting = taken && !awaited.size && !background.size && !open_tools.size && last_message?.type === 'assistant'
      ? window_state(pid, env) : null;
    const idle = resting?.status === 'idle' && last_message.at > 0 && resting.updatedAt >= last_message.at;
    if (!idle || entries.length) idle_since = idle ? Date.now() : 0;
    else if (Date.now() - idle_since >= interval) return finish();
    // The turn is over but its background tasks run on: say so once, until the window works again.
    if (entries.some(entry => !entry.isSidechain && ['assistant', 'user'].includes(entry.type))) waiting_noted = false;
    if (!waiting_noted && resting_on_background()) { waiting_noted = true; task.on_activity?.('waiting'); }
    if (!process_alive(pid)) return chat ? finish('这位成员的 Claude 窗口在这轮私聊结束前关闭了') : finish('', '所在的原窗口在这一轮结束前关闭了');
    if (stop_asked) return try_stop();
    const elapsed = Date.now() - since;
    if (!chat) {
      if (!taken && !noted && elapsed >= unstarted_after) {
        noted = true;
        task.on_note?.('已投递到原窗口，但它还没开始处理：原窗口可能处于跳过审批模式（需在窗口中批准这条消息）或仍在忙。');
      }
      return;
    }
    const state = window_state(pid, env);
    waiting_since = state?.status === 'waiting' ? waiting_since || Date.now() : 0;
    if (waiting_since && Date.now() - waiting_since >= waiting_after) {
      return finish(`这位成员的 Claude 窗口停在“${state.waitingFor || '等待确认'}”超过 ${Math.round(waiting_after / 1000)} 秒（可能在等你批准一项操作），请到窗口里处理后重新发送`);
    }
    if (!taken && elapsed >= start_after) {
      return finish(`已投递到这位成员的 Claude 窗口，但 ${Math.round(start_after / 1000)} 秒内它没有开始处理：窗口可能在等你确认这条消息、仍在忙，或跨会话收件箱（非公开接口）已变化`);
    }
    if (elapsed >= turn_limit) finish(`这轮私聊在 Claude 窗口里超过 ${Math.round(turn_limit / 60_000)} 分钟仍未结束，已停止等待`);
  };
  const timer = setInterval(tick, interval);
  timer.unref();
  /** Pass one entry of the turn on: its steps to the process log in the stream-json shape, its text as a remark. */
  function report(entry) {
    if (entry.isSidechain) return;
    // A background agent's report closes its call, which stayed running since the launch.
    for (const { id, status, summary } of log_path ? task_notifications(entry) : []) {
      task.on_output?.(log_path, `${JSON.stringify({ type: 'user', timestamp: entry.timestamp,
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: summary || status, is_error: status === 'failed' }] } })}\n`);
    }
    if (!['assistant', 'user'].includes(entry.type)) return;
    if (log_path) task.on_output?.(log_path, `${JSON.stringify({ type: entry.type, timestamp: entry.timestamp, message: entry.message,
      ...(launches_background(entry) ? { background: true } : {}) })}\n`);
    // Only entries of the turn that took the message reach here, so this is the window's own work, never "not started yet".
    const phase = events.phase(entry);
    if (phase) task.on_activity?.(phase, events.tool(entry), events.call(entry));
    const note = events.note(entry);
    if (note) task.on_note?.(note);
  }
  /** Whole lines the log gained since the last read; a line still being written waits for the next. */
  function read_appended() {
    // A window that has not written its session yet creates the log with the first message it takes.
    if (!file && session_id) file = session_path(session_id, env);
    let size;
    try { size = file ? statSync(file).size : 0; } catch { return []; }
    if (size <= offset) return [];
    const chunk = Buffer.alloc(size - offset), handle = openSync(file, 'r');
    try { readSync(handle, chunk, 0, chunk.length, offset); } finally { closeSync(handle); }
    offset = size;
    pending = Buffer.concat([pending, chunk]);
    const end = pending.lastIndexOf(0x0a);
    if (end < 0) return [];
    const lines = pending.subarray(0, end).toString('utf8').split('\n');
    pending = pending.subarray(end + 1);
    return lines.map(json_line).filter(Boolean);
  }
  /** Note the tool calls of the turn that have not returned yet. */
  function track_tools(entry) {
    for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      if (entry.type === 'assistant' && block?.type === 'tool_use') open_tools.add(block.id);
      if (entry.type === 'user' && block?.type === 'tool_result') open_tools.delete(block.tool_use_id);
    }
  }
  /**
   * Note the background tasks the turn launched (see `launches_background`), by tool call and task ID, and drop each
   * once its `<task-notification>` naming that tool call reaches the window, or a `TaskStop` result names its task (a
   * stopped task never reports). A shell command left running in the background (a server) reports only when it exits
   * or Claude Code stops it at its timeout; a stop the runner asks for meanwhile ends the watch (`try_stop`).
   */
  function track_background(entry) {
    const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
    const at = Date.parse(entry.timestamp) || Date.now(), result = entry.toolUseResult;
    for (const block of blocks) if (entry.type === 'assistant' && block?.type === 'tool_use') calls.set(block.id, { name: block.name, input: block.input || {} });
    const results = entry.type === 'user' ? blocks.filter(block => block?.type === 'tool_result') : [];
    if (launches_background(entry)) {
      const task_id = result.backgroundTaskId || result.taskId || result.agentId || '';
      for (const block of results) {
        background.set(block.tool_use_id, task_id);
        const call = calls.get(block.tool_use_id);
        listed.set(block.tool_use_id, { kind: background_kind(call?.name), title: background_title(call), started_at: at });
      }
    }
    // A schedule the turn set (CronCreate) or cancelled (CronDelete); it is shown, not waited for.
    for (const block of results.filter(item => !item.is_error)) {
      const call = calls.get(block.tool_use_id);
      if (call?.name === 'CronCreate' && result?.id) {
        listed.set(`cron:${result.id}`, { kind: 'schedule', title: call.input.prompt, schedule: result.humanSchedule, next_at: result.nextFireAt, started_at: at });
      }
      if (call?.name === 'CronDelete' && call.input.id) listed.end(`cron:${call.input.id}`, 'stopped', at);
    }
    const stopped = entry.type === 'user' && result?.task_id && results.some(block => !block.is_error) ? result.task_id : '';
    for (const [id, task_id] of background) if (stopped && task_id === stopped) { background.delete(id); listed.end(id, 'stopped', at); }
    for (const { id, status } of task_notifications(entry)) { background.delete(id); listed.end(id, background_state(status), at); }
  }
  /**
   * Whether the turn is over and the window only waits for its background tasks: the turn's last message is the
   * assistant's, no tool call is open, and the window registered idle no earlier than that message (as the turn end
   * checks), so a stale idle state from before the turn's last step is not taken for it.
   */
  function resting_on_background() {
    if (!taken || !background.size || open_tools.size || last_message?.type !== 'assistant' || !(last_message.at > 0)) return false;
    const state = window_state(pid, env);
    return state?.status === 'idle' && state.updatedAt >= last_message.at;
  }
  /** Send the one Esc key of a stop once the turn can take it, or say why the turn was not stopped. */
  function try_stop() {
    const now = Date.now();
    if (stop_sent) {
      if (now - stop_sent >= stop_end_wait) unstopped('已向 Claude 窗口发送停止键，但这一轮仍未结束');
      return;
    }
    // A window resting while its background tasks run has no turn to stop: the watch ends, and the tasks run on.
    if (resting_on_background()) return finish('', '停止时原窗口在等后台任务，后台任务仍在运行');
    const ready = taken && !open_tools.size && window_state(pid, env)?.status === 'busy';
    if (!ready) {
      if (now - stop_asked >= stop_tool_wait) unstopped(open_tools.size ? '工具仍在执行，未能停止' : !taken ? '消息还在 Claude 窗口的队列里，未能停止' : 'Claude 窗口一直没有处于执行中，未能停止');
      return;
    }
    stop_sent = now;
    const sent = stop_key?.() || { ok: false, reason: '无法向 Claude 窗口发送停止键' };
    if (!sent.ok) unstopped(sent.reason);
  }
  /**
   * A stop that did not take: a chat turn fails with the reason. A room task's turn goes on in the window, so the watch
   * keeps following it until it really ends (the runner's next stop request tries again), and only its log says why.
   */
  function unstopped(reason) {
    if (chat) return finish(reason);
    clearInterval(stop_timer);
    stop_timer = null; stop_asked = 0; stop_sent = 0;
    if (log_path) task.on_output?.(log_path, `${JSON.stringify({ type: 'codiscuss.stop', sent: false, reason })}\n`);
    // Nothing is left to stop in a window that sits idle with no tool running: the turn is over even when the log shows
    // no end the watch knows (a later Claude Code may record turns differently), so the member is not held busy for good.
    if (taken && !open_tools.size && window_state(pid, env)?.status === 'idle') finish('', '停止时原窗口已空闲');
  }
  /** Whether an entry brings the report of background work this turn launched (a turn's prompt or a queued message), not yet put to the runner. */
  function reports_background(entry) {
    return !chat && typeof task.on_followup === 'function' && !asked.has(entry)
      && task_notifications(entry).some(item => background.has(item.id));
  }
  /**
   * Put a background report to the runner (`on_followup`) before reading on, the entries from it waiting in `held`: once
   * the execution has ended it opens a follow-up and the window's turn on the report is followed there; 'keep' opens
   * nothing and goes on waiting for the rest; a refusal (the member works on something else) ends the watch.
   */
  function ask(entry) {
    asked.add(entry);
    asking = true;
    const reports = task_notifications(entry).filter(item => background.has(item.id));
    // The window takes interjections through its inbox, so a follow-up can take them too.
    Promise.resolve().then(() => task.on_followup(reports, handle, { steer: true })).catch(() => false).then(answer => {
      asking = false;
      // 'keep': this report opens nothing, the rest of the listed work is still followed.
      if (answer === 'keep') { for (const item of reports) background.delete(item.id); return tick(); }
      if (answer !== true) { held = []; return quit(); }
      if (residual) resume();
      tick();
    });
  }
  /** A kept watch's report became a follow-up: follow the window's turn on it as the task's own turn. */
  function resume() {
    done = false; residual = false; taken = true; noted = true; error = null; awaited.clear(); open_tools.clear();
    last_message = null; idle_since = 0; waiting_noted = false; stop_asked = 0; stop_sent = 0;
  }
  /**
   * While kept: wait for the next report of the background work already listed, and drop what the turn stops itself
   * (TaskStop). Work launched meanwhile (a later task in the same window) is not taken on. Ends once nothing is left,
   * the window closed, or the runner stops it.
   */
  function follow_reports(entries) {
    for (const [index, entry] of entries.entries()) {
      if (reports_background(entry)) { held = entries.slice(index); return ask(entry); }
      const stopped = entry.type === 'user' && entry.toolUseResult?.task_id
        && Array.isArray(entry.message?.content) && entry.message.content.some(block => block?.type === 'tool_result' && !block.is_error)
        ? entry.toolUseResult.task_id : '';
      for (const [id, task_id] of background) if (stopped && task_id === stopped) background.delete(id);
    }
    if (!background.size || !process_alive(pid)) quit();
  }
  /** Stop reading the log for good; the handle closes unless this watch already ended and closed it. */
  function quit() {
    const open = !done || residual;
    done = true; residual = false;
    clearInterval(timer); clearInterval(stop_timer);
    window_watches.get(file)?.delete(presence);
    if (open) on_end?.();
  }
  /** A schedule the turn set (CronCreate) starts the window's schedule listener, which keeps it across executions. */
  function note_schedules(entry) {
    if (entry.type !== 'user' || !entry.toolUseResult?.id || typeof task.on_schedule !== 'function') return;
    for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      const call = block?.type === 'tool_result' && !block.is_error ? calls.get(block.tool_use_id) : null;
      if (call?.name === 'CronCreate') listen_schedules(file, pid, { task, log_path, stop_key, interval, env }).add(entry.toolUseResult.id, schedule_of(entry, call));
    }
  }
  /** Whether only background work the turn launched keeps this watch going: it could still bring a report. */
  function lingers() {
    return !chat && (residual || (!done && background.size > 0)) && typeof task.on_followup === 'function' && process_alive(pid);
  }
  return {
    get done() { return done; },
    expect(item, receipt) {
      if (done) return false;
      awaited.add(item);
      if (receipt?.id != null) receipts.set(item, receipt);
      return true;
    },
    forget(item) { awaited.delete(item); receipts.delete(item); },
    lingers,
    /** The execution completed: keep following only the reports of the background work listed so far (`follow_reports`). */
    linger() {
      if (!lingers()) return false;
      if (!residual) { residual = true; done = true; clearInterval(stop_timer); stop_timer = null; stop_asked = 0; stop_sent = 0; }
      return true;
    },
    stop() {
      // A kept watch has no turn of its own to stop: it just stops following.
      if (residual) { quit(); return true; }
      if (done) return false;
      if (!stop_asked) { stop_asked = Date.now(); stop_timer = setInterval(tick, stop_poll); stop_timer.unref(); setImmediate(tick); }
      return true;
    },
    cancel() { done = true; clearInterval(timer); clearInterval(stop_timer); window_watches.get(file)?.delete(presence); },
  };
}

// Per session log of an open window: the room task watches on it, each saying whether it follows a turn now, and the
// listener for the schedules the member set there (`listen_schedules`).
const window_watches = new Map();
const schedule_listeners = new Map();

/** Whether a watch on this log follows a room task's turn now; a schedule fire then belongs to that execution. */
function following_turn(file) {
  return [...(window_watches.get(file) || [])].some(watch => watch.following());
}

/**
 * Listen to one window's session log for the schedules the member set there, across room executions: from the CronCreate
 * a room task's watch saw (and any later one) until CronDelete, a one-off schedule's fire, or the window closing. When
 * one fires, Claude Code starts a turn on its own: `system/scheduled_task_fire` naming the task (`taskId`, `cron`,
 * `prompt`), then an `isMeta` user prompt with that prompt (2.1.325, 2026-11-14). A fire while a watch follows a room
 * task's turn belongs to that execution. Otherwise it goes to the latest room task's `on_schedule`: `true` (the runner
 * opened a scheduled execution) starts a watch on that turn, `'stop'` ends the listener (the member is no longer the
 * host or not granted), `'drop'` forgets that one schedule (set before the owner's last stop), anything else leaves the
 * turn unfollowed. The listener only reads the log: it writes no session and holds no
 * member busy. `setup`: `{task, log_path, stop_key, interval, env}` of the latest room task, renewed by each new watch.
 */
function listen_schedules(file, pid, setup) {
  const existing = schedule_listeners.get(file);
  if (existing) { existing.adopt(setup); return existing; }
  const crons = new Map(), calls = new Map();
  let offset = statSync(file).size, pending = Buffer.alloc(0), asking = false, held = [];
  const timer = setInterval(tick, setup.interval || WINDOW_POLL_MS);
  timer.unref();
  setup.task.on_schedule_listener?.(true);
  const listener = { crons, add: (id, cron) => crons.set(id, cron), adopt(next) {
    if (setup.task.on_schedule_listener !== next.task.on_schedule_listener) {
      next.task.on_schedule_listener?.(true);
      setup.task.on_schedule_listener?.(false);
    }
    Object.assign(setup, next);
  }, end };
  schedule_listeners.set(file, listener);
  return listener;
  function tick() {
    if (asking) return;
    const entries = [...held.splice(0), ...read_lines()];
    for (const [index, { entry, start }] of entries.entries()) {
      const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
      for (const block of blocks) if (entry.type === 'assistant' && block?.type === 'tool_use') calls.set(block.id, { name: block.name, input: block.input || {} });
      for (const block of blocks) {
        const call = entry.type === 'user' && block?.type === 'tool_result' && !block.is_error ? calls.get(block.tool_use_id) : null;
        if (call?.name === 'CronCreate' && entry.toolUseResult?.id) crons.set(entry.toolUseResult.id, schedule_of(entry, call));
        if (call?.name === 'CronDelete' && call.input?.id) crons.delete(call.input.id);
      }
      if (entry.type !== 'system' || entry.subtype !== 'scheduled_task_fire' || !crons.has(entry.taskId)) continue;
      const cron = crons.get(entry.taskId);
      if (cron.recurring === false) crons.delete(entry.taskId);
      if (following_turn(file)) continue;
      held = entries.slice(index + 1);
      return fire(entry, start, cron);
    }
    if (!crons.size || !process_alive(pid)) end();
  }
  function fire(entry, start, cron) {
    const prompt = String(entry.prompt || cron.prompt || '');
    if (!prompt) return tick();
    asking = true;
    const { task } = setup, handle = new EventEmitter();
    let watch = null;
    handle.kill = () => watch?.stop();
    // The Esc key goes into the owner's own window; only the owner's stop sends it, never the runner's shutdown.
    handle.stop_on_shutdown = false;
    const schedule = { id: String(entry.taskId), schedule: String(cron.schedule || entry.cron || ''), prompt, ...(cron.set_at ? { set_at: cron.set_at } : {}) };
    Promise.resolve().then(() => task.on_schedule(schedule, handle)).catch(() => false).then(answer => {
      asking = false;
      if (answer === 'stop') return end();
      // This schedule no longer comes in (the owner stopped the member after it was set); later ones still may.
      if (answer === 'drop') crons.delete(schedule.id);
      // The turn's prompt is the schedule's prompt: it marks the turn the watch follows, from the fire on.
      if (answer === true) {
        watch = watch_window_turn({ file, offset: start, pid, marker: prompt.slice(0, SCHEDULE_MARKER_CHARS), log_path: setup.log_path }, task,
          { interval: setup.interval, env: setup.env, stop_key: setup.stop_key, handle, on_end: () => handle.emit('close', 0) });
      }
      tick();
    });
  }
  /** Whole lines the log gained, each with the byte offset it starts at; a line still being written waits. */
  function read_lines() {
    let size;
    try { size = statSync(file).size; } catch { return []; }
    if (size <= offset) return [];
    const chunk = Buffer.alloc(size - offset), descriptor = openSync(file, 'r');
    try { readSync(descriptor, chunk, 0, chunk.length, offset); } finally { closeSync(descriptor); }
    const base = offset - pending.length;
    offset = size;
    pending = Buffer.concat([pending, chunk]);
    const lines = [];
    let position = 0;
    for (let end = pending.indexOf(0x0a); end >= 0; end = pending.indexOf(0x0a, position)) {
      const entry = json_line(pending.subarray(position, end).toString('utf8'));
      if (entry) lines.push({ entry, start: base + position });
      position = end + 1;
    }
    pending = pending.subarray(position);
    return lines;
  }
  function end() {
    clearInterval(timer);
    crons.clear();
    if (schedule_listeners.get(file) === listener) {
      schedule_listeners.delete(file);
      setup.task.on_schedule_listener?.(false);
    }
  }
}

/** A schedule as its CronCreate result names it, with when it was set (ms; 0 when the log does not say). */
function schedule_of(entry, call) {
  const result = entry.toolUseResult;
  return { schedule: String(result.humanSchedule || call.input?.cron || ''), prompt: String(call.input?.prompt || ''),
    recurring: result.recurring !== false, set_at: Date.parse(entry.timestamp) || 0 };
}

/**
 * Whether a session-log entry is the result of a tool call that goes on in the background and reports later through a
 * `<task-notification>`: an `Agent` result marked `isAsync`, a `Bash` result naming its `backgroundTaskId`, or a
 * `Monitor` result naming its `taskId` and `timeoutMs`. A `persistent` monitor runs as long as the session and is not waited for; its
 * events come as notifications without a tool call and end nothing.
 */
/** The kind of background work a tool launched, by the tool's name. */
function background_kind(name) {
  return name === 'Agent' || name === 'Task' ? 'agent' : name === 'Monitor' ? 'monitor' : 'command';
}

/** What a background tool call says it is for: its description, else its command or prompt. */
function background_title(call) {
  const input = call?.input || {};
  return String(input.description || input.command || input.prompt || call?.name || '');
}

function launches_background(entry) {
  const result = entry.type === 'user' ? entry.toolUseResult : null;
  return Boolean(result?.isAsync || result?.backgroundTaskId || (result?.taskId && result.timeoutMs && !result.persistent));
}

/**
 * The background task reports a session-log entry carries, as `{id, status, summary}` with `id` the tool call that
 * started the task: a `<task-notification>` in a queued message, or in the prompt of the turn it starts.
 */
function task_notifications(entry) {
  const text = entry.type === 'attachment' ? prompt_text(entry.attachment?.prompt) : entry.type === 'user' ? prompt_text(entry.message?.content) : '';
  const field = (block, name) => block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim() || '';
  return [...text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)]
    .map(([, block]) => ({ id: field(block, 'tool-use-id'), status: field(block, 'status'), summary: field(block, 'summary') }))
    .filter(item => item.id);
}

/**
 * One user message as a stream-json input line, with the task's images as base64 image blocks after the text, the way a
 * screenshot pasted into Claude Code reaches the model (measured on 2.1.325, 2026-11-14). An image the API would refuse
 * for size stays out, so it never fails the turn; its local copy is still named in the text.
 */
export function claude_input(text, images = [], uuid) {
  const blocks = images.filter(image => image.size <= MAX_INLINE_IMAGE_BYTES).map(image => ({ type: 'image',
    source: { type: 'base64', media_type: image.content_type, data: readFileSync(image.path).toString('base64') } }));
  return `${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }, ...blocks] } })}\n`;
}

/** Normalize one headless chat stdout stream without retaining thinking or duplicating completed text blocks. */
function chat_stdout(task, log_path, session_id) {
  const pending = new Map();
  let message_id, text_index;
  function record(line, event) {
    if (event?.type === 'result') pending.clear();
    const receipt = pending.get(event?.uuid);
    if (receipt && event.type === 'user' && event.isReplay === true && event.session_id === session_id
      && !event.parent_tool_use_id && prompt_text(event.message?.content) === receipt.text) {
      pending.delete(event.uuid);
      task.on_diagnostic?.({ interjection_confirmed: receipt.id });
    }
    if (event?.type === 'user' && event.isReplay === true) return;
    if (event?.type === 'stream_event') {
      if (event.parent_tool_use_id || event.session_id !== session_id) return;
      const part = event.event;
      if (part?.type === 'message_start') { message_id = part.message?.id; text_index = undefined; }
      if (part?.type === 'content_block_start') text_index = part.content_block?.type === 'text' ? part.index : undefined;
      if (part?.type === 'message_stop') { message_id = undefined; text_index = undefined; }
      if (message_id && text_index !== undefined && part?.type === 'content_block_delta' && part.index === text_index
        && part.delta?.type === 'text_delta' && part.delta.text) {
        const entry = { id: `text-${message_id}-${text_index}`, kind: 'message', append: part.delta.text };
        task.on_output(log_path, `${JSON.stringify({ type: 'codiscuss.entry', entry })}\n`);
      }
      return;
    }
    const blocks = event?.message?.content;
    if (event?.type === 'assistant' && !event.parent_tool_use_id && event.session_id === session_id
      && message_id && event.message?.id === message_id && text_index !== undefined
      && blocks?.length === 1 && blocks[0]?.type === 'text') {
      const content = [{ ...blocks[0], codiscuss_detail_id: `text-${message_id}-${text_index}` }];
      line = JSON.stringify({ ...event, message: { ...event.message, content } });
    }
    task.on_output(log_path, `${line}\n`);
  }
  return { record, input(text, id) {
    const uuid = id == null ? undefined : randomUUID();
    if (uuid) pending.set(uuid, { id, text });
    return claude_input(text, [], uuid);
  } };
}

function process_alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Keep Claude's pending prompts scoped to one process and send decisions with the original tool inputs. */
function claude_approvals(child, notify) {
  const pending = new Map(), seen = new Set();
  let closed = false;
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  function resolve_request(id, status) {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    clearTimeout(entry.timer);
    let sent = false;
    if (status !== 'closed' && !child.stdin.destroyed && !child.stdin.writableEnded && child.exitCode === null) {
      const response = status === 'allowed' ? { behavior: 'allow', updatedInput: entry.input }
        : { behavior: 'deny', message: status === 'expired' ? '审批超时 / Approval timed out.' : '房主拒绝 / The session owner declined.' };
      try { send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } }); sent = true; }
      catch { /* Broken stdin cannot carry the owner's decision. */ }
    }
    notify({ kind: 'approval_resolved', request_id: id, status: sent ? status : 'closed' });
    return sent;
  }
  function record(event) {
    const { type, request, request_id: id } = event || {};
    if (type === 'control_cancel_request') { resolve_request(id, 'closed'); return true; }
    if (type === 'control_response') return true;
    if (type !== 'control_request') return false;
    if (closed || request?.subtype !== 'can_use_tool' || typeof id !== 'string' || !id || seen.has(id)
      || typeof request.tool_name !== 'string' || !request.input || typeof request.input !== 'object' || Array.isArray(request.input)) return true;
    seen.add(id);
    const expires_at = Date.now() + APPROVAL_TIMEOUT_MS;
    pending.set(id, { input: request.input, expires_at, timer: setTimeout(() => resolve_request(id, 'expired'), APPROVAL_TIMEOUT_MS) });
    const subject = tool_subject({ input: request.input });
    // Keep shell text intact: an over-limit command must not become approvable with its tail hidden.
    const command = subject.length > APPROVAL_SUBJECT_LIMIT && !SHELL_TOOL_NAMES.test(request.tool_name)
      ? subject.slice(0, APPROVAL_SUBJECT_LIMIT - 1).toWellFormed() + '…' : subject;
    notify({ kind: 'approval_requested', request_id: id, tool: request.tool_name, command, expires_at });
    return true;
  }
  return { record, start: () => send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'initialize' } }),
    approve(id, decision) {
      const entry = pending.get(id);
      if (!entry || !['allow', 'deny'].includes(decision)) return false;
      if (entry.expires_at <= Date.now()) { resolve_request(id, 'expired'); return false; }
      return resolve_request(id, decision === 'allow' ? 'allowed' : 'denied');
    },
    close() { closed = true; for (const id of pending.keys()) resolve_request(id, 'closed'); } };
}

/** Use one official Claude process per turn and resume the persisted session, or post into the member's open window. */
async function deliver(config, binding, task, spawn_process = spawn, user_home, options = {}) {
  const window = held_window(config, binding);
  // Only a task written for the window names its credential file; a background process gets it through its environment.
  if (window?.inbox && task.inbox) return inbox_delivery(config, window, task, options);
  binding = adopted_fork(config, binding, Boolean(window));
  const session_id = binding.session_id || randomUUID();
  try { bind_access(task.access_path, session_id); }
  catch (error) { throw not_sent(error); }
  // Streamed events show the turn's progress; the final line is still the result that decides success.
  // A rewound or forked member first forks its earlier session into the ID it is now bound to, cut at `at` when given.
  const fork = binding.fork ? ['--resume', binding.fork.from, '--fork-session', ...(binding.fork.at ? ['--resume-session-at', binding.fork.at] : []), '--session-id', session_id]
    : [binding.session_id ? '--resume' : '--session-id', session_id];
  // Claude Code records a new session's system prompt at its first request and reuses it on every resume until the session
  // is compacted, so the current text is passed at every launch: ignored while the record holds, taken up after compaction.
  const system = task.system_text ? ['--append-system-prompt', task.system_text] : [];
  // Keep read/write lockdown and the existing full bypass unchanged. The runner must explicitly offer an owner channel.
  const approval_enabled = task.chat && config.project_access === 'auto' && typeof task.on_approval === 'function';
  // The prompt goes in as the first stdin message and stdin stays open, so an interjection can follow while the turn runs.
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...fork,
    ...(task.chat ? ['--include-partial-messages', '--replay-user-messages'] : []),
    ...(approval_enabled ? ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'] : []),
    ...(config.model ? ['--model', config.model] : []), ...(config.effort ? ['--effort', config.effort] : []),
    ...claude_permissions(config, task, user_home), ...system];
  let child;
  try {
    const persisted = await persisted_claude_env();
    child = spawn_process(config.executable, args, {
      cwd: launch_directory(config, task), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...soffice_env(standalone_claude_env(process.env, () => persisted)), CODISCUSS_EXTRA_COMMANDS: JSON.stringify(task_extra_commands(task)), DISCUSS_ACCESS_FILE: task.access_path },
    });
  } catch (error) { throw not_sent(error); }
  tree_killable(child);
  let spawned = false;
  const max_run_ms = cli_max_run_ms();
  let timed_out = false;
  const limit_timer = setTimeout(() => {
    timed_out = true;
    child.kill();
    task.on_failure(cli_timeout_reason(max_run_ms), { retryable: false });
  }, max_run_ms);
  child.once('error', () => clearTimeout(limit_timer));
  const log_path = resolve(task.directory, `claude-${task.id}.log`);
  let last_record = null, api_error = null, stall_timer = null, gave_up = false;
  const stall_ms = Number(process.env.CODISCUSS_CLAUDE_RETRY_STALL_MS) || CONNECTION_STALL_MS;
  task.on_recovery?.({ kind: 'claude_process', session_id, log_path,
    offset: existsSync(log_path) ? statSync(log_path).size : 0 });
  // Background tasks the process started and has not reported: it stays up for them after its result, and says so.
  const background = new Set(), listed = new BackgroundTasks(task);
  // Whether the last turn ended (its result came): a background report after that starts a new turn of the process.
  let turn_over = false;
  /**
   * Such a report goes to the runner first (`on_followup`), the output held meanwhile: once the execution has ended it
   * opens a follow-up (续报) and the turn goes on there. On refusal the process stops: it would write the member's session
   * beside the next delivery.
   */
  const follow = event => {
    turn_over = false;
    if (typeof task.on_followup !== 'function') return;
    child.stdout.pause();
    const reports = [{ id: String(event.task_id || ''), status: String(event.status || ''), summary: String(event.summary || '') }];
    // stdin closed after the first result, so the follow-up takes no interjection.
    Promise.resolve().then(() => task.on_followup(reports, child, { steer: false })).catch(() => false)
      // 'keep' leaves the process up for the rest of its background work.
      .then(answer => { if (answer !== true && answer !== 'keep') child.kill(); child.stdout.resume(); });
  };
  // Kept past a completed execution while background work it left runs (the runner asks), so that work's report can come back.
  child.lingers = () => background.size > 0 && child.exitCode === null && child.signalCode === null;
  child.linger = child.lingers;
  const chat_output = task.chat ? chat_stdout(task, log_path, session_id) : null;
  const approvals = approval_enabled ? claude_approvals(child, task.on_approval) : null;
  if (!chat_output) child.stdout.on('data', chunk => task.on_output(log_path, chunk));
  const pending_edits = new Map();
  track_edits(claude, task);
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    if (!line.trim()) return;
    const event = json_line(line);
    if (approvals?.record(event)) return;
    chat_output?.record(line, event);
    if (chat_output) {
      if (event?.type === 'result') last_record = event;
    } else last_record = event?.is_error || event?.permission_denials?.length ? event : null;
    if (!event) return;
    api_error = claude_api_error(event) || api_error;
    // A retry shows on the card instead of silence; dropped connections with no reply for CONNECTION_STALL_MS stop the turn.
    const retry = claude_api_retry(event);
    if (retry) {
      task.on_note?.(room_text('连接 Claude 接口失败，正在第 {attempt}/{max} 次重试', { attempt: retry.attempt, max: retry.max }));
      if (retry.connection && !stall_timer) stall_timer = setTimeout(() => {
        gave_up = true;
        child.kill();
        task.on_failure(room_text('连接 Claude 接口中断后 {minutes} 分钟仍未恢复，已停止本次执行；多为网络或代理不稳定，可稍后重试', { minutes: Math.round(stall_ms / 60_000) }));
      }, stall_ms);
      return;
    }
    if (event.type === 'assistant') { clearTimeout(stall_timer); stall_timer = null; }
    if (event.type === 'system' && event.subtype === 'task_started' && event.is_backgrounded) {
      background.add(event.task_id);
      listed.set(event.task_id, { kind: event.task_type === 'local_agent' ? 'agent' : event.task_type === 'local_bash' ? 'command' : 'monitor',
        title: event.description, started_at: Date.now() });
    }
    if (event.type === 'system' && event.subtype === 'task_notification') {
      background.delete(event.task_id);
      listed.end(event.task_id, background_state(event.status));
      if (turn_over) follow(event);
    }
    if (event.type === 'result') {
      approvals?.close();
      turn_over = true;
      if (background.size) task.on_activity?.('waiting');
      // With streamed input Claude waits for more after its result; closing stdin lets it exit.
      if (!child.stdin.writableEnded) child.stdin.end();
    }
    const phase = claude.events.phase(event);
    if (phase) task.on_activity?.(phase, claude.events.tool(event), claude.events.call?.(event));
    const note = claude.events.note(event);
    if (note) task.on_note?.(note);
    report_edits(claude, event, task, pending_edits);
  });
  child.stdin.on('error', () => approvals?.close());
  child.stderr.on('data', chunk => task.on_output(log_path, chunk));
  child.once('close', code => {
    clearTimeout(limit_timer);
    clearTimeout(stall_timer);
    approvals?.close();
    if (!spawned || timed_out || gave_up) return;
    const denials = claude_result_denials(last_record);
    if (denials.length) task.on_denials?.(denials);
    const error = claude_result_error(code, last_record);
    if (error && api_error) task.on_failure(claude_error_reason(api_error), { retryable: !api_error.lasting, ...claude_failure_class(api_error) });
    else if (error) task.on_failure(error);
    else task.on_exit?.();
  });
  task.on_process(child);
  await new Promise((resolve_spawn, reject) => {
    child.once('spawn', () => { spawned = true; resolve_spawn(); });
    child.once('error', error => spawned ? task.on_failure(error.message) : reject(not_sent(error)));
  });
  approvals?.start();
  child.stdin.write(claude_input(task.prompt, task.images));
  // A failed spawn creates no session; only a successfully started process can be resumed.
  task.on_binding(session_id);
  // An interjection reaches the turn at its next tool call; text written in one go without tools waits for the next turn.
  const steer = (text, id) => {
    if (child.stdin.writableEnded || child.exitCode !== null) return false;
    child.stdin.write(chat_output ? chat_output.input(text, id) : claude_input(text));
    task.on_output(log_path, `${JSON.stringify({ type: 'codiscuss.interjection', text })}\n`);
    return true;
  };
  return { session_id, status: 'accepted', capabilities: PROCESS, steer, ...(approvals ? { approve: approvals.approve } : {}) };
}

/** Where Claude keeps one session's log, or '' when this machine has none by that ID. */
function session_path(session_id, env = process.env, home = homedir()) {
  const projects = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
  if (!existsSync(projects)) return '';
  return readdirSync(projects).map(dir => join(projects, dir, `${session_id}.jsonl`)).find(existsSync) || '';
}

/**
 * Remove a session Claude stored on this machine: its log, the folder beside it (subagent logs, tool output), its file
 * edit history and shell environment. Returns what was removed and the shared stores Claude may still hold it in.
 */
function remove_session(session_id, { env = process.env, home = homedir() } = {}) {
  const root = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const file = session_path(session_id, env, home);
  const todos = join(root, 'todos');
  const paths = [file, file && file.replace(/\.jsonl$/, ''), join(root, 'file-history', session_id), join(root, 'session-env', session_id),
    ...(existsSync(todos) ? readdirSync(todos).filter(name => name.startsWith(`${session_id}-`)).map(name => join(todos, name)) : [])];
  // The prompt history (history.jsonl) is shared by every Claude window and stays as it is.
  return { removed: remove_session_files(paths), kept: ['shared_stores'] };
}

/** Whether Claude stored a session by that ID on this machine, e.g. whether a pending fork already happened. */
function session_exists(session_id, { env = process.env, home = homedir() } = {}) {
  return Boolean(session_id && session_path(session_id, env, home));
}

/** The directory a session was made in, from its log; Claude resumes a session only there. '' when it recorded none. */
function session_cwd(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, env, home);
  if (!file) return '';
  return readFileSync(file, 'utf8').split('\n').map(line => { try { return JSON.parse(line).cwd; } catch { return undefined; } }).find(Boolean) || '';
}

/** Trigger the public /compact command only in an idle, persisted session and wait for its own success events. */
async function compact_context(session_id, { profile, spawn_process = spawn, env = process.env, signal } = {}) {
  if (!profile?.executable || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(session_id || '')) return { status: 'unsupported' };
  const persisted = await persisted_claude_env();
  env = standalone_claude_env(env, () => persisted);
  if (signal?.aborted) return { status: 'failed' };
  if (claude_window(session_id, env, { read_inbox: false })) return { status: 'busy' };
  const cwd = session_cwd(session_id, { env });
  if (!cwd) return { status: 'unsupported' };
  const args = ['-p', '--resume', session_id, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--permission-prompts', 'none',
    ...(profile.model ? ['--model', profile.model] : [])];
  delete env.DISCUSS_ACCESS_FILE;
  let child;
  try { child = tree_killable(spawn_process(profile.executable, args, { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })); }
  catch { return { status: 'failed' }; }
  return new Promise(resolve_result => {
    let boundary = false, completed = false, aborted = false;
    const abort = () => { aborted = true; child.kill(); };
    const timer = setTimeout(abort, COMPACT_TIMEOUT_MS);
    const finish = code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve_result({ status: code === 0 && !aborted && completed ? 'completed' : 'failed' });
    };
    child.once('close', finish);
    child.once('error', () => finish(null));
    child.stdin.on('error', abort);
    child.stderr.resume();
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      const event = json_line(line);
      if (event?.session_id !== session_id) return;
      if (event.type === 'system' && event.subtype === 'compact_boundary' && event.compact_metadata?.trigger === 'manual') boundary = true;
      if (event.type === 'result') completed = boundary && event.subtype === 'success' && event.is_error === false;
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    child.stdin.end(claude_input('/compact'));
  });
}

/** One log entry as a conversation message; tool results, side chains and what Claude Code itself injected are left out. */
function session_message(entry) {
  if (!['user', 'assistant'].includes(entry.type) || entry.isSidechain || entry.isMeta || entry.isCompactSummary) return null;
  const content = entry.message?.content;
  const text = entry.type === 'user' ? typed_prompt(prompt_text(content))
    : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n').trim() : '';
  return text ? { role: entry.type, text, at: entry.timestamp || '' } : null;
}

/** Every session log on this machine, newest first; with `cwd`, those of that directory's project folder when it has one. */
function session_logs(cwd, env, home) {
  const projects = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
  if (!existsSync(projects)) return { files: [], narrowed: false };
  // Claude names a project folder after its directory with every other character as '-' (2.1.325).
  const own = cwd ? resolve(cwd).replace(/[^A-Za-z0-9]/g, '-').toLowerCase() : '';
  const folders = readdirSync(projects);
  const narrowed = Boolean(own) && folders.some(folder => folder.toLowerCase() === own);
  const files = [];
  for (const folder of narrowed ? folders.filter(name => name.toLowerCase() === own) : folders) {
    let names;
    try { names = readdirSync(join(projects, folder)); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = join(projects, folder, name);
      try { const info = statSync(file); files.push({ file, id: name.slice(0, -6), updated_at: info.mtime.toISOString(), size: info.size }); }
      catch { /* Removed while listing. */ }
    }
  }
  return { files: files.sort((left, right) => right.updated_at.localeCompare(left.updated_at)), narrowed };
}

/** What a browsing window shows of one session: the title the owner or Claude gave it, else the start of its first prompt. */
function describe_session({ file, id, updated_at, size }) {
  const { head, tail } = edge_entries(file);
  const cwd = head.find(entry => typeof entry.cwd === 'string' && entry.cwd)?.cwd || '';
  // Claude resumes a session only in the directory it recorded, so one without it cannot join.
  if (!cwd) return null;
  const title = tail.findLast(entry => entry.type === 'custom-title' && entry.customTitle)?.customTitle
    || tail.findLast(entry => entry.type === 'ai-title' && entry.aiTitle)?.aiTitle
    || prompt_title(head.map(session_message).find(message => message?.role === 'user')?.text);
  return { id, title: String(title || ''), cwd, updated_at, size };
}

/**
 * One page of the sessions Claude Code keeps on this machine, newest first, as `claude --resume` lists them
 * (titles and log layout read on 2.1.325; not an official interface). `cwd` keeps one directory's sessions.
 */
function list_sessions({ cwd = '', env = process.env, home = homedir(), ...page } = {}) {
  const { files, narrowed } = session_logs(cwd, env, home);
  const accept = found => (!cwd || narrowed || same_path(found, cwd)) && (!page.accept || page.accept(found));
  return page_sessions(files, describe_session, { ...page, accept });
}

/** The last messages of one session, for the owner to recognise it before a member resumes it. */
function preview_session(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, env, home);
  if (!file) throw new Error(`本机找不到 Claude 会话 ${session_id}`);
  const info = statSync(file);
  const described = describe_session({ file, id: session_id, updated_at: info.mtime.toISOString(), size: info.size });
  if (!described) throw new Error(`Claude 会话 ${session_id} 没有记录原工作目录，无法续接`);
  return { ...described, ...preview_messages(file, session_message) };
}

/** Fork on the next turn at the last answer before the first marked prompt; a cut before any answer starts anew. */
function branch(profile, session_id, markers, { always, env, home }) {
  const file = session_path(session_id, env, home);
  if (!file) throw new Error(`本机找不到 Claude 会话 ${session_id}`);
  const entries = log_entries(file);
  const index = entries.findIndex(entry => entry.type === 'user' && marked(prompt_text(entry.message?.content), markers));
  if (index < 0) return always ? { session_id: randomUUID(), fork: { from: session_id, at: '' } } : null;
  const at = entries.slice(0, index).findLast(entry => entry.type === 'assistant' && entry.uuid)?.uuid;
  return at ? { session_id: randomUUID(), fork: { from: session_id, at } } : { session_id: '' };
}

/** Claude's user settings: what it runs with when the card leaves model or effort empty. */
function defaults(profile, { env = process.env, home = homedir() } = {}) {
  try {
    const settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'), 'utf8'));
    return { model: typeof settings.model === 'string' ? settings.model : '', effort: typeof settings.effortLevel === 'string' ? settings.effortLevel : '' };
  } catch { return { model: '', effort: '' }; }
}

/** The model and effort a session last ran with, from its own log; no turn is started. */
function session_settings(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, env, home);
  if (!file) return null;
  return newest_record(file, '"type":"api-request"', record => record.type === 'api-request' && CLAUDE_MAIN_SOURCES.includes(record.querySource)
    && typeof record.params?.model === 'string' ? { model: record.params.model, effort: String(record.params.output_config?.effort || '') } : null);
}

/** Claude's initialization exposes its model picker; the query process never persists a session or loads MCP servers. */
function models(profile, options) {
  const args = ['--safe-mode', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  return query_catalog(profile, args, (send, finish) => ({
    start: () => send({ type: 'control_request', request_id: 'catalog', request: { subtype: 'initialize' } }),
    line: line => {
      const reply = json_line(line);
      if (reply?.type !== 'control_response' || reply.response?.request_id !== 'catalog') return;
      if (reply.response.subtype !== 'success') return finish(new Error('Claude 模型目录查询失败，请检查 CLI 版本与登录'));
      finish(null, (reply.response.response?.models || []).map(model => model_entry(model.value, model.displayName,
        model.supportedEffortLevels || (model.supportsEffort ? undefined : []))));
    },
  }), options);
}

/** Read installed, user-invocable skills from initialization; no prompt, hooks, MCP servers or saved session. */
function skills(profile, options = {}) {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"disableAllHooks":true}'];
  return query_catalog(profile, args, (send, finish) => ({
    start: () => send({ type: 'control_request', request_id: 'skills', request: { subtype: 'initialize' } }),
    line: line => {
      const reply = json_line(line);
      if (reply?.type !== 'control_response' || reply.response?.request_id !== 'skills') return;
      const commands = reply.response.response?.commands;
      if (reply.response.subtype !== 'success' || !Array.isArray(commands)) return finish(new Error('Claude 未返回技能目录'));
      finish(null, commands.filter(command => !command.builtin).map(command => ({
        id: command.name, label: command.name, description: command.description || '', prompt: `/${command.name} `,
      })));
    },
  }), { ...options, cwd: profile.cwd || homedir(), catalog_label: '技能' });
}

/** Read only this background delivery's log slice, requiring its own successful result and matching session. */
function recover_turn(record) {
  const unknown = { status: 'unknown', exact: false };
  if (record?.kind !== 'claude_process' || !record.session_id || !record.log_path
    || !Number.isSafeInteger(record.offset) || record.offset < 0) return unknown;
  const bytes = readFileSync(record.log_path);
  if (bytes.length <= record.offset) return unknown;
  const output = bytes.subarray(record.offset).toString('utf8');
  const entries = output.trim().split(/\r?\n/).map(json_line).filter(Boolean);
  const results = entries.filter(entry => entry.type === 'result');
  const result = results[0];
  if (results.length !== 1 || entries.at(-1) !== result || result.session_id !== record.session_id
    || entries.some(entry => entry.session_id && entry.session_id !== record.session_id)) return unknown;
  if (result.is_error === true) return { status: 'failed', exact: true };
  if (result.is_error !== false || result.subtype !== 'success') return unknown;
  return { status: 'completed', exact: true, text: entries.map(events.note).filter(Boolean).at(-1) || '',
    denied: claude_denials(JSON.stringify(result)).length > 0 };
}


/**
 * Each message's final output count. stream-json repeats the count as of the message's start (a few tokens); the session
 * log keeps the final one, so a turn summed from the stream alone undercounts output (24,020 logged as 96).
 */
function claude_final_outputs(file) {
  const outputs = new Map();
  if (!file || !existsSync(file)) return outputs;
  for (const entry of log_entries(file)) {
    const message = entry.message;
    if (entry.type === 'assistant' && message?.id && Number.isFinite(message.usage?.output_tokens)) outputs.set(message.id, message.usage.output_tokens);
  }
  return outputs;
}

function claude_turn(entries, final_outputs = new Map()) {
  const messages = new Map();
  for (const entry of entries) {
    const message = entry.message;
    if (entry.type !== 'assistant' || !message?.usage) continue;
    if (!message.id) return null;
    messages.set(message.id, message.usage);
  }
  if (!messages.size) return null;
  const turn = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  for (const [id, usage] of messages) {
    turn.input += usage.input_tokens || 0;
    turn.cache_read += usage.cache_read_input_tokens || 0;
    turn.cache_write += usage.cache_creation_input_tokens || 0;
    turn.output += Math.max(usage.output_tokens || 0, final_outputs.get(id) || 0);
  }
  return turn;
}

/**
 * A per-model usage limit Claude Code reported in this turn's error text ("hit your Fable weekly limit · resets …"),
 * as an exhausted weekly window of that model's group; credentials are never read (#17061, #17070).
 */
function claude_model_limit(entries) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const error = claude_api_error(entries[index]);
    if (error?.kind !== 'rate_limit') continue;
    const limit = /hit your (.+?) limit\b/i.exec(error.text)?.[1];
    const family = /\b(fable|opus|sonnet|haiku)\b/i.exec(limit || '')?.[1].toLowerCase();
    if (!family) continue;
    const group = family[0].toUpperCase() + family.slice(1);
    return { kind: 'seven_day', minutes: 7 * 24 * 60, group, models: [`claude-${family}`, family], used: 1,
      resets_at: claude_failure_class(error).reset_at || 0 };
  }
  return null;
}

const auth_plan_cache = new Map();
const AUTH_STATUS_TIMEOUT_MS = 1500;
const AUTH_PLAN_CACHE_MS = 5 * 60 * 1000;
const AUTH_PLAN_RETRY_MS = 60 * 1000;

/** Read only the subscription tier from Claude's CLI, without retaining or reporting its auth output. */
export function claude_auth_plan(executable, { env = process.env, home = homedir(), run = spawnSync } = {}) {
  if (!executable) return '';
  const config_dir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const key = JSON.stringify([executable, config_dir]);
  const cached = auth_plan_cache.get(key);
  if (cached?.expires > Date.now()) return cached.plan;
  let plan = '';
  try {
    const result = run(executable, ['auth', 'status', '--json'], {
      env, encoding: 'utf8', timeout: AUTH_STATUS_TIMEOUT_MS, maxBuffer: 16 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    if (!result.error && result.status === 0) {
      const { loggedIn, authMethod, planTier, subscriptionType } = JSON.parse(result.stdout);
      const tier = planTier || subscriptionType;
      if (loggedIn === true && authMethod === 'claude.ai' && typeof tier === 'string'
          && /^(?:free|pro|max(?:[ _-]?(?:5|20)x)?|ultra|team|enterprise)$/i.test(tier)) plan = tier;
    }
  } catch { /* Unsupported or unavailable. Never log auth output or errors. */ }
  auth_plan_cache.set(key, { plan, expires: Date.now() + (plan ? AUTH_PLAN_CACHE_MS : AUTH_PLAN_RETRY_MS) });
  return plan;
}

/**
 * The member's context after the turn, the plan limits and this turn's tokens, read from the turn's log in one pass (the
 * session file when there is no log). The context is the main agent's last call: a sub-agent's calls (with
 * `parent_tool_use_id`, or `isSidechain` in the session file) hold their own, smaller context, though they count in the turn.
 */
function claude_usage(id, { env, home, log_path, profile, run_auth_status } = {}) {
  const entries = log_path && existsSync(log_path) ? log_entries(log_path) : [];
  const main = entry => entry.type === 'assistant' && entry.message?.usage && !entry.parent_tool_use_id && !entry.isSidechain;
  const stored = () => { try { return newest_record(session_path(id, env, home), 'assistant', entry => main(entry) && entry.message); } catch { return null; } };
  const message = entries.findLast(main)?.message || stored();
  const limits = entries.findLast(entry => entry.type === 'rate_limit_event' && entry.rate_limit_info?.unifiedWindows)?.rate_limit_info.unifiedWindows;
  const windows = [];
  for (const [kind, minutes] of [['five_hour', 300], ['seven_day', 10080]]) {
    const limit = limits?.[kind];
    if (Number.isFinite(limit?.utilization)) windows.push({ kind, minutes, used: limit.utilization, resets_at: limit.resetsAt });
  }
  const model_limit = claude_model_limit(entries);
  if (model_limit) windows.push(model_limit);
  const usage = message?.usage;
  // The API returns the plain model ID; only the member's own setting says it asked for the 1M variant.
  const extended = [message?.model, profile?.model].some(model => String(model || '').includes('[1m]'));
  const used = usage ? usage.input_tokens + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) : 0;
  // The turn's result names each model's window; the main agent's model is the one its last call ran on.
  const models = entries.findLast(entry => entry.type === 'result' && entry.modelUsage)?.modelUsage || {};
  const reported = models[message?.model]?.contextWindow;
  // Claude's windows are 200K or 1M: a context past 200K can only be in the 1M one (seen 733K on a plain ID, #15675).
  const window = Number.isFinite(reported) && reported > 0 ? reported
    : extended || used > CLAUDE_STANDARD_WINDOW ? CLAUDE_EXTENDED_WINDOW : 0;
  const context = usage && { used, window };
  let final_outputs;
  try { final_outputs = claude_final_outputs(session_path(id, env, home)); } catch { final_outputs = new Map(); }
  const turn = entries.length ? claude_turn(entries, final_outputs) : null;
  const plan = windows.length ? claude_auth_plan(profile?.executable, { env, home, run: run_auth_status }) : '';
  return context || windows.length || turn ? { context, account: { windows, ...(plan && { plan }) }, turn } : null;
}

/** Claude Code's behaviour; its static facts are in profiles.mjs. */
const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const USAGE_LINE = /^Current (session|week(?: \(([^)]+)\))?):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets\s+(\w{3})\s+(\d+)(?:,\s*|\s+at\s+)(\d+)(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\))?\s*$/i;
const USAGE_UNAVAILABLE = /\b(?:temporarily unavailable|couldn['’]t load|failed to load usage data|loading usage data)\b/i;

/** Resolve a yearless reset in the CLI's time zone, dated at the next occurrence. */
function usage_reset(match, now) {
  const [, , , , month, day, hour, minute, meridiem, zone] = match;
  const month_index = USAGE_MONTHS.findIndex(value => value.toLowerCase() === month.toLowerCase());
  if (month_index < 0 || +hour < 1 || +hour > 12 || +(minute || 0) > 59) return 0;
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric',
    month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const parts = at => Object.fromEntries(format.formatToParts(at).map(part => [part.type, +part.value]));
  const local_stamp = at => {
    const { year, month, day, hour, minute } = parts(at);
    return Date.UTC(year, month - 1, day, hour, minute);
  };
  const local_year = parts(now).year;
  for (const year of [local_year, local_year + 1]) {
    const stamp = Date.UTC(year, month_index, +day, +hour % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0), +(minute || 0));
    if (new Date(stamp).getUTCDate() !== +day) continue;
    // Sampling both sides also covers a repeated hour at the fall DST transition.
    const candidates = [-1, 1].map(side => stamp + side * 86_400_000)
      .map(sample => stamp - (local_stamp(sample) - sample))
      .filter(at => at > now && local_stamp(at) === stamp).sort((left, right) => left - right);
    if (candidates.length) return candidates[0] / 1000;
  }
  return 0;
}

/** Normalize Claude Code's zero-turn /usage JSON into account and model windows. */
export function parse_claude_quota(result, now = Date.now()) {
  if (result?.is_error || result?.num_turns !== 0 || result?.total_cost_usd !== 0 || typeof result.result !== 'string') return null;
  if (USAGE_UNAVAILABLE.test(result.result)) return null;
  const windows = [];
  for (const line of result.result.split(/\r?\n/)) {
    const match = USAGE_LINE.exec(line.trim());
    if (!match || +match[3] > 100) continue;
    const session = match[1].toLowerCase() === 'session';
    const group = match[2] && match[2].toLowerCase() !== 'all models' ? match[2] : '';
    let resets_at = 0;
    if (match[4]) {
      try { resets_at = usage_reset(match, now); } catch { continue; }
      if (!resets_at) continue;
    }
    const model = group.toLowerCase().replace(/\s+only$/, '').replace(/\s+/g, '-');
    windows.push({ kind: session ? 'five_hour' : 'seven_day', minutes: session ? 300 : 10080,
      used: +match[3] / 100, resets_at, ...(group && { group, models: [`claude-${model}`, model] }) });
  }
  return windows.length ? { windows } : null;
}

/** Ask the member's own CLI without inspecting its sign-in files. */
async function quota(profile, { env = process.env, run = execFile } = {}) {
  if (!profile.executable) return null;
  const command_env = standalone_claude_env(env);
  delete command_env.DISCUSS_ACCESS_FILE;
  return new Promise(resolve_quota => {
    run(profile.executable, ['-p', '/usage', '--output-format', 'json'],
      { env: command_env, windowsHide: true, encoding: 'utf8', timeout: USAGE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) return resolve_quota(null);
        try { resolve_quota(parse_claude_quota(JSON.parse(stdout))); }
        catch { resolve_quota(null); }
      });
  });
}

export const claude = {
  quota,
  quota_identity: (_profile, { env = process.env } = {}) => env.CLAUDE_CONFIG_DIR || '',
  recover_turn,
  id: 'claude', catalog_source: 'claude-cli',
  workspace_metadata: { files: ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json'], directories: ['.claude'] },
  into_window: claude_inbox_ready,
  // An attached window's stop handle is only confirmed during delivery.
  preflight_stoppable: (profile, binding) => !(profile.project_access === 'own' && profile.session_id
    && (binding.session_id ?? profile.session_id) === profile.session_id),
  deliver, chat, events,
  session: { compact: compact_context, usage: claude_usage, path: session_path, exists: session_exists, owns: session_exists, cwd: session_cwd, branch, settings: session_settings,
    list: list_sessions, preview: preview_session, remove: remove_session,
    // Every conversation Claude keeps, with its prompt history; login (.credentials.json) and settings stay.
    history: ({ env = process.env, home = homedir() } = {}) => ['projects', 'file-history', 'session-env', 'todos', 'shell-snapshots', 'history.jsonl']
      .map(name => join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), name)) },
  models: { list: models, defaults },
  skills,
};
