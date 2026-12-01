# X / Twitter

`scripts/x.py` 使用 [twscrape](https://github.com/vladkens/twscrape) 0.21.0 读取 X 站内接口。使用用户授权的本机会话，只提供搜索、读推文和用户时间线，不提供发帖、点赞或私信操作。这是非官方客户端，X 接口或会话变化后可能失效。

## 调用

```sh
uv run scripts/x.py search 'from:OpenAI lang:en'
uv run scripts/x.py search '"Claude Code" since:2026-11-01 until:2026-11-08' --sort Latest
uv run scripts/x.py topic <推文ID或链接> --all
uv run scripts/x.py feed user/OpenAI user/AnthropicAI
uv run scripts/x.py status
```

| 命令 | 说明 |
|---|---|
| `search '<查询>' [--page N] [--sort Latest\|Top]` | 每页 20 条，限第 1–5 页，默认最新；`has_more` 通过多取一条判断。翻页会重新读取前面的结果，实时内容可能变化 |
| `topic <id或链接>... [--all]` | 一次最多 3 帖；正文和直接回复，默认最多 20 条回复，`--all` 最多尝试 100 条 |
| `feed user/<用户名>...` | 一次最多 3 个账号，每个最多 20 条时间线内容，可能包含转帖和置顶；不提供全站热门或个性化首页 |
| `status` | 检查本机会话，并用一次真实搜索验证接口；`verified: true` 才算可用 |
| `login` | 由用户在本机终端隐藏输入本人授权的两项会话值；再次运行会更新同一条会话 |

`--proxy`、`--output <文件>`、`--raw` 放在命令前。例如 `uv run scripts/x.py --output x-search.json search 'from:NASA'`。代理和时区沿用 `~/.forum-browsing/config.json`。

## 请求预算与并发

- 同一状态目录下所有 X 命令跨进程串行运行；等待 30 秒仍被占用则返回 `busy`，本轮先用其他渠道，不立即反复启动。进程异常退出后系统会释放锁。
- 数据接口请求间隔至少 10 秒，包括上游分页和内部重试；每次命令最多 24 次数据请求。间隔记录保存在 `~/.forum-browsing/x/rate.json`，换窗口或重启不会清零。此限制针对搜索/推文/用户数据接口，不是对上游初始化脚本下载次数的统计。
- 429、API 错误码 88 或剩余额度为 0 时停止本次调用，整个 X 渠道至少冷却 15 分钟；`Retry-After` 或 `x-rate-limit-reset` 要求更久则取更长时间。HTML 拦截至少冷却 30 分钟；普通 CLI 在冷却期不会发起网络读取。
- 不主动持续轮询，不为测试主动触发限流。同一任务复用已经拿到的结果。任务级查/逛预算见 `SKILL.md`；不要通过拆分命令、改状态目录、清除冷却或切换账号规避预算。
- 这些数值是本 Skill 的保守使用策略，并非 X 公布的安全阈值，也不能保证账号不受限制。

## 读取边界

- `topic` 的 `complete` 始终为假：X 会折叠、排序或隐藏回复，分页停止不能证明全部读完。`posts_count` 是 X 报告的回复数加正文，`read_count` 是实际拿到的条数；两者相等也不能推断所有嵌套回复均可见。
- `n` 是本次返回顺序，`reply_to` 是推文 ID，不是楼号。需要嵌套讨论时，沿回复的 `url` 再读 `topic`，仍遵守每次任务的帖子预算。
- 正文保留文字与展开后的外链；引用/转帖的链接在 `links` 中。图片和视频只计数，不等于已看过媒体。X Article 只作为标题和预览线索，不声称读过全文。
- `--raw` 附加 twscrape 解析后的推文模型，`raw_source` 会注明；不是 HTTP 响应，不含 Cookie 或认证头。
- 常用搜索组合：`from:用户名`、`lang:en`、`since:YYYY-MM-DD`、`until:YYYY-MM-DD`、精确短语、`-filter:retweets`。按用户问题选择，不默认限定语言。
- 单次普通调用最多等待 90 秒，回复最多 180 秒。账号池保留接口锁和限流冷却；没有可用账号时最多等 5 秒后报错，不重置锁绕过冷却，也不把失败当空结果。

## 首次授权与失效后恢复

1. 用户在自己的浏览器登录 X。
2. 用户在本机终端运行 `uv run scripts/x.py login`。
3. 在 X 页面按 F12 → Application（应用）→ Cookies → `https://x.com`，把 `auth_token`、`ct0` 的 Value 分别粘贴到终端的隐藏输入。
4. 运行 `uv run scripts/x.py status` 验证，再运行 `python scripts/check.py --site x`（macOS / Linux 用 `python3`）更新站点状态。

会话仅存于 `~/.forum-browsing/x/accounts.db`，状态目录限制为当前用户可访问（Windows 还允许 SYSTEM）。不要通过聊天、命令行参数或共享文件传递凭据。`login` 保存成功只表示输入已入库，不代表接口验证通过。

## 失败分类

| 错误 | 说明与处理 |
|---|---|
| `not_logged_in` / `logged_in: false` | 没有保存可用会话；由用户运行 `login` |
| `no_account` | 会话不可用，或请求接口正在占用/冷却；不直接断言 Cookie 失效。等冷却结束再试，必要时由用户检查 X 登录状态 |
| `busy` | 其他窗口/任务正在读取 X，等待上限已到；本轮先用其他站，不立即重试 |
| `request_budget` / `target_limit` | 达到本次命令的请求/目标上限；交付已有结果并停止，不自动拆分命令绕过 |
| `rate_limited` / `cooldown` | 已记录限流或拦截冷却；等待提示的时间，不重置锁或删除状态文件 |
| `blocked` | 上游返回 HTML 拦截，至少冷却 30 分钟；由用户在 X 页面检查验证，不当作普通零命中 |
| `timeout` / `request_failed` | 网络、上游接口或解析失败；报告异常类别，不输出认证响应 |
| `not_found` | 指定推文/用户不存在或当前账号不可见，不推断已删除 |
| `probe_empty` | 状态检查没有读到已知账号内容，尚不能判为可用 |

失效时先交付已有内容，其他站照常运行；无人值守任务把错误写进报告，不请求用户即时输入。
