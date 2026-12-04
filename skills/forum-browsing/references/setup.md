# 首次使用与环境

只在两种情况下读本文：`~/.forum-browsing/sites.json` 不存在，或者某个站点运行时报了环境错误（缺依赖、未安装、连不上、未登录）。

## 新设备首次配置顺序（按需渐进，不一次全配）

新电脑第一次使用时，不要把 12 个站点的安装和登录命令一股脑全抛给用户，按下面三步渐进引导：

1. **先只检查零依赖免登录站，确认网络与基础可用性**：
   `scripts/check.py` 只依赖 Python 3.10+ 标准库；第一步显式指定 `--site v2ex,hackernews,reddit`，即使本机已装 `uv`，也不会在第一步拉起其余 9 个站点的第三方依赖或浏览器：
   ```sh
   # Windows
   python scripts/check.py --site v2ex,hackernews,reddit

   # macOS / Linux
   python3 scripts/check.py --site v2ex,hackernews,reddit
   ```
   （已安装 `uv` 时也可运行 `uv run scripts/check.py --site v2ex,hackernews,reddit`。）
   - 若 `v2ex`、`hackernews`、`reddit` 已是 `ready`，且用户当前问题用这几个免登录站就能回答，直接开查即可。
   - 若连免登录海外站都不通，先按下方「本机配置与合规边界」引导用户在 `~/.forum-browsing/config.json` 配置 `proxy`，再重跑同一命令。
2. **需要更多站点时，再按需补基础工具并分站检查**：
   - 其余站点脚本通过 `uv` 自动拉取各自依赖。本机没有 `uv` 时，先问用户一句是否安装（装在当前账号下，不需要管理员），同意后由你直接运行官方安装命令，不要只报告缺失后停下：Windows `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`，macOS/Linux `curl -LsSf https://astral.sh/uv/install.sh | sh`（以 [uv 官方文档](https://docs.astral.sh/uv/getting-started/installation/) 为准）。装完新开的终端才能找到 `uv`，当前会话找不到时用安装输出里给出的完整路径。被沙箱或权限拦下时按本机方式申请放行，仍不行再请用户自己运行这条命令。装好后对需要的免登录站点按站运行 `python scripts/check.py --site bilibili,youtube,linuxdo,douyin`（Linux.do、微信公众号搜索、知乎、抖音、即刻另需安装 Google Chrome）。
3. **只针对用户点名要用的站点逐个引导登录**：
   询问用户平时主要看哪几个需要登录的站点（如 Linux.do 站内搜索、知乎、X、小红书、B 站字幕、即刻、抖音搜索），**只给出他选中的那几个站点的 `login` 命令**；用户每完成一个，就运行 `python scripts/check.py --site <站点>` 复检确认状态变为 `ready`，不催促配置暂时不用的站点。

## 用到哪个站补哪个站

用户这次要查的站不是 `ready` 时，只补这个站缺的东西，补完运行 `python scripts/check.py --site <站点>` 复检，然后接着完成原来的查询。一次只问一句“要不要现在装 X”，不要把整张表抛给用户；顺带想查、用户没点名的站不可用时直接跳过，在回答末尾说明即可。

| 站点 | 缺什么时 | 你征得同意后代做 | 只能用户本人做 |
|---|---|---|---|
| V2EX、Hacker News、Reddit | Python 3.10+；网络不通时配代理 | 用户给出代理端口后写入 `config.json` | — |
| B 站 | `uv`（首次运行自动装 yt-dlp） | 装 `uv`（第 2 步命令） | 要字幕和完整评论时扫码登录 |
| YouTube | `uv`；能访问 YouTube 的代理 | 装 `uv`；写代理配置 | 被人机验证拦截时导出 Cookie |
| X | `uv`（首次运行自动装 twscrape） | 装 `uv` | 在终端隐藏输入本人的 `auth_token`、`ct0` |
| Linux.do、微信公众号搜索、知乎、抖音、即刻 | `uv`；Google Chrome | 装 `uv` | 安装 Chrome；需要登录的站在弹窗里登录 |
| 小红书 | xiaohongshu-mcp 两个程序文件 | 下载程序（见下方“小红书”） | 扫码登录 |

`uv` 装一次，所有需要它的站共用。各站的具体命令见下方“各站点前提条件与首次设置”。

## 环境检查

```sh
# Windows（macOS / Linux 将 python 换为 python3；已装 uv 也可用 uv run）
python scripts/check.py
python scripts/check.py --site hackernews,v2ex
python scripts/check.py --site hackernews,v2ex --deep
```

首次检查依赖 `uv` 的站点时会自动下载各自依赖，可能需要一两分钟。`--site` 只更新指定站点；加 `--deep` 验证真实搜索和首条结果读帖。预算、冷却和结果判读见 [渠道体检流程](health.md)。

检查会逐站给出状态和补救办法，结果写回 `sites.json`：
- `ready`：可以直接用。
- `partial`：只能用一部分功能，`detail` 里写明能做什么、不能做什么。例如 Linux.do 未登录时，能读列表和公开帖，但不能站内搜索。
- `unavailable`：本次跳过该站脚本。Linux.do 仍可按站点档案使用宿主 web 工具搜索公开索引。

处理方式：
- 只用 `ready` 和 `partial` 的站。不可用的站不要每次都去试，只在回答末尾用一句话说明它没用上的原因，以及 `fix` 里需要用户做什么。
- 登录、扫码、安装程序这些操作都由用户自己在本机终端完成。用户补齐后，对相应站点重新运行一次检查。

## 各站点前提条件与首次设置

- **零依赖免登录站（仅需 Python 3.10+）**：
  - **V2EX**：公开接口 + sov2ex 索引，只需网络，无需 `uv` 或登录。
  - **Hacker News**：通过 Algolia 公开接口读取，免登录，网络检查走公共代理配置。
  - **Reddit**：使用 Arctic Shift 公开归档（延迟约 36 小时），标准库即可访问，沿用公共代理配置，无需账号、密钥或 Chrome。旧的 `~/.forum-browsing/reddit/` 配置保留，归档脚本不读取它。

以下站点需要安装 [uv](https://docs.astral.sh/uv/)：

- **微信公众号**：已知文章链接可直接读取；关键词搜索使用真实 Chrome 打开搜狗微信，通常可匿名使用，受限词需登录。
- **知乎、抖音、即刻**：需要真实 Chrome 和各站独立配置。用户在技能目录运行对应命令并在弹窗登录，随后把同一命令的 `login` 换成 `status` 核实会话（抖音匿名可读单条视频文案和少量评论）：
  ```sh
  uv run scripts/zhihu.py login
  uv run scripts/douyin.py login
  uv run scripts/jike.py login
  ```
- **X / Twitter**：通过 twscrape 0.21.0 读取，需要用户本人授权的 X 会话。
  1. 用户先在自己的浏览器登录 X，再在本机终端运行 `uv run scripts/x.py login`。
  2. 按提示从开发者工具读取 `auth_token`、`ct0`，分别在终端隐藏输入。不要把值发到聊天、写进命令行或 Skill。
  3. 运行 `uv run scripts/x.py status`；只有真实搜索通过才判为可用。会话保存在 `~/.forum-browsing/x/accounts.db`，不随 Skill 分享。
  4. 具体搜索语法、回复覆盖限制和错误分类见 `x.md`。X 会话与其他站独立，X 失败不影响其他站。
- **B 站**：第一次运行时 `uv` 会自动安装 yt-dlp 和 qrcode。不登录也能搜索、读简介；要字幕和完整评论时，由用户在本机终端运行 `uv run scripts/bilibili.py login`，用手机 B 站扫码（建议小号），会话存到 `~/.forum-browsing/bilibili/cookies.txt`。详见 `bilibili.md`。
- **YouTube**：需要能访问 YouTube 的代理（读 `config.json` 的 `proxy`）。默认匿名读取；本机有 Node.js 时脚本会自动启用它作为 yt-dlp 需要的 JS 运行时。被人机验证拦截时按 `youtube.md` 由用户导出 Cookie 文件。
- **Linux.do**：
  1. 安装 Google Chrome。第一次运行时，`uv` 会自动安装 Scrapling 依赖，需要一两分钟。
  2. 由用户运行 `uv run scripts/linuxdo.py login`，在弹出的 Chrome 窗口里正常登录。登录前可以读列表和公开帖，站内搜索要登录后才能用。验证页不等于登录失效；遇到验证先按 `linuxdo.md` 继续查公开索引，不必重装依赖或反复运行全站检查。
- **小红书**：通过本机的开源服务 [xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) 读取（`xhs.py` 脚本本身仅用 Python 标准库）。
  1. 从[发布页](https://github.com/xpzouying/xiaohongshu-mcp/releases)下载 v2.7.3 或更新的版本，把本系统对应的两个文件放到 `~/.xiaohongshu-mcp`（目录可以用环境变量 `XHS_MCP_DIR` 改）：

     | 系统 | 文件 |
     |---|---|
     | Windows | `xiaohongshu-mcp-windows-amd64.exe`、`xiaohongshu-login-windows-amd64.exe` |
     | macOS | `xiaohongshu-mcp-darwin-arm64`、`xiaohongshu-login-darwin-arm64` |
     | Linux | `xiaohongshu-mcp-linux-amd64`、`xiaohongshu-login-linux-amd64` |

     - 用户要查小红书而服务还没装时，先问一句是否下载（两个文件约 28 MB，Apache-2.0 开源，装在当前账号下），同意后由你直接下载，不要只报告缺失后停下。固定地址是 `https://github.com/xpzouying/xiaohongshu-mcp/releases/latest/download/<文件名>`，例如 Windows 在 PowerShell 运行 `New-Item -ItemType Directory -Force ~/.xiaohongshu-mcp; foreach ($f in 'xiaohongshu-mcp-windows-amd64.exe','xiaohongshu-login-windows-amd64.exe') { Invoke-WebRequest "https://github.com/xpzouying/xiaohongshu-mcp/releases/latest/download/$f" -OutFile "$HOME/.xiaohongshu-mcp/$f" }`。下载不了时（网络不通先配代理），再请用户从发布页手动下载。
     - macOS 和 Linux 下载后要执行 `chmod +x`。
     - 不要用 v2.5.5 及更早的版本，它们搜索时会挂起直到超时。
  2. 由用户扫码登录：把环境变量 `COOKIES_PATH` 设为 `~/.xiaohongshu-mcp/cookies.json`，运行登录程序，再用手机小红书扫码。
     - `check.py` 输出的 `fix` 里有本机可以直接执行的命令。
     - 建议用小号，因为同一个账号的网页端只能登录一处。
  3. 服务第一次启动时会自己下载浏览器，可能要等几分钟。

## 可选增强

本技能只读文字。下面的能力由其他技能提供，不装不影响查帖；用户需要时再装，不替用户自动安装。

- **看视频画面**：[claude-video](https://github.com/bradautomates/claude-video)（MIT，技能名 `watch`，用法 `/watch <链接或本地文件> <问题>`）。它把视频抽成带时间戳的画面帧和文字稿交给 AI 看，B 站、YouTube 的教程类视频字幕说不清画面时用它。
  - Claude Code：在会话里依次输入 `/plugin marketplace add bradautomates/claude-video`、`/plugin install watch@claude-video`，然后新开会话。
  - Codex：在终端依次运行 `codex plugin marketplace add bradautomates/claude-video`、`codex plugin add watch@claude-video`。
  - 其他支持 Agent Skills 的软件：`npx skills add bradautomates/claude-video -g --skill watch`（需要 Node.js）。
  - 它另需 Python 3.10+、FFmpeg 和最新版 yt-dlp，YouTube 还需要 Deno；缺什么它会提示。安装步骤以它的 README 为准（2026-12-03 核对）。

## 共享运行环境（沙箱或 uv 缓存不可用时）

`uv run` 每次在 `uv` 缓存里建环境。沙箱里缓存目录常常不可写；把缓存挪到深层目录又会让 curl_cffi 的 DLL 因路径过长加载失败。所以在短路径预装一份共享环境，由用户或不受沙箱限制的成员建一次：

```sh
# Windows（PowerShell）
cd ~/.forum-browsing
uv venv venv --python 3.12
uv pip install --python venv/Scripts/python.exe "scrapling[fetchers]==0.5.1" "twscrape==0.21.0" "yt-dlp==2026.11.23" "qrcode==8.2"

# macOS / Linux
cd ~/.forum-browsing
uv venv venv --python 3.12
uv pip install --python venv/bin/python "scrapling[fetchers]==0.5.1" "twscrape==0.21.0" "yt-dlp==2026.11.23" "qrcode==8.2"
```

脚本头部的依赖版本更新时，按同样命令重装一次。

## 本机配置与合规边界

和机器有关的设置写在 `~/.forum-browsing/config.json`，不写进 Skill：

```json
{"proxy": "http://127.0.0.1:7890", "utc_offset": "+08:00"}
```

- `proxy`：需要代理才能访问时才填。也可以用环境变量 `FORUM_PROXY`。
- `utc_offset`：用户所在时区。只在机器的系统时区和用户所在时区不一致时才需要填。
- 已有 Linux 图形环境可配置 `linuxdo_display`（如 `:91`）与 `linuxdo_headful: true`，让日常读取沿用登录时的显示环境；没有这个环境时不要照抄。Windows 日常读取默认隐藏，只有 `login` 打开可见窗口。
- 状态根目录默认是 `~/.forum-browsing`，可以用环境变量 `FORUM_STATE_DIR` 改。
- **不要放在 AppData 下**：MSIX 打包的宿主（Claude、Codex 桌面版等）会把写入 AppData 的内容重定向到各自的包目录，结果是每个宿主各存一份会话，一边登录了，另一边看不到。
- **合规与隐私边界**：仅使用用户本人授权的本机会话做只读检索，遵守各目标站点的服务条款及脚本内置的请求间隔与冷却限制；分享或打包 Skill 时只包含技能目录本身，`~/.forum-browsing` 和 `~/.xiaohongshu-mcp` 含有本机登录状态，严禁随包分发。
