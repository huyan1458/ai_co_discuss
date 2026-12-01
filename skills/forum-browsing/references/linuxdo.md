# Linux.do

这是一个 Discourse 论坛，前面有 Cloudflare。站内搜索、RSS 与读帖用 `scripts/linuxdo.py`：真实 Chrome 先正常加载首页，再由同一网页发起同源 GET；不要直接导航到 JSON URL，也不要用 curl 的 403 推断脚本不可用。脚本不自动点击或解答真人挑战；验证拦截时按下文转公开索引继续。

## 为什么必须先加载首页、再在同一页面请求

**客户端的两个问题**：旧实现用浏览器导航直接打开 `/search.json` 等接口，没有先加载正常 HTML 页面；公开读帖每次还会创建并删除临时 Profile，无法保留上一次的浏览器状态。使用真实 Chrome 只能保证浏览器存在，不等于完成了正常页面初始化。

**官方机制与判断边界**：Cloudflare 的 JavaScript Detections 可在 HTML 页面中注入检测脚本，API/AJAX 响应不注入；后续请求可以携带浏览器取得的验证状态。页面导航和页面内 `fetch` 的请求上下文也不同。因而「先加载首页 → 同页请求」能保留正常的初始化、Cookie 和请求上下文，这是本次修复的依据。我们没有 L 站的 Cloudflare 规则或命中日志，尚未隔离究竟是哪项信号决定放行，不能声称已证实某一风控规则，也不能说所有 JSON 直访都会被拦。[官方机制说明](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/javascript-detections/)

**2026-11-10 的对照结果**：

| 访问方式 | 结果 |
|---|---|
| 旧脚本直接导航 JSON 接口 | Windows、Linux 均收到验证页 |
| 单独加载首页，退出后再启动旧脚本搜索 | Windows 仍收到验证页；仅保留 Profile 不足以解决本次问题 |
| 首页加载后，从同一页面正常请求搜索接口 | 两端均成功返回 50 条，全程无人工点击 |

**后续排查**：先检查客户端是否仍走这条请求链，是否复用本工具的固定 Profile 和既有代理配置，再按下文的失败分类处理；不为排查反复请求受阻接口。账号登录凭据和 Cloudflare 验证状态是两回事，收到验证页时无法据此判断账号是否退出登录。`cf-mitigated: challenge` 可识别验证响应，但不能证明一定需要人工点击；Cloudflare 也有无需交互的验证类型。真正要求用户交互时再由用户处理。[响应识别](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/)、[验证类型](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/)

## 调用

```sh
uv run scripts/linuxdo.py <命令>   # 路径相对于本 Skill 目录
```

| 命令 | 说明 | 是否需要登录 |
|---|---|---|
| `search '<查询>' [--page N]` | 站内搜索，每页约 50 条，按搜索排名排序；每个话题最多带 3 条命中片段 | 需要 |
| `topic <id>... [--all] [--authenticated]` | 读帖。先用持久匿名会话，404 时改用登录会话试一次，成功标 `"via": "login"`；`--authenticated` 直接用登录会话 | 公开帖不需要 |
| `feed latest top/daily tag/<标签>...` | 读 RSS 列表，每个约 30 条；`top/` 后面还可以接 `weekly`、`monthly` | 不需要 |
| `status` | 向服务器核实当前登录的账号 | — |
| `login [--anonymous]` | 打开本工具的可见 Chrome，由用户完成验证或登录；`--anonymous` 只恢复匿名读帖会话 | — |

- 全部命令串行执行，每两次请求至少间隔 10 秒。会话被其他任务占用时，最多排队等 3 分钟。
- 单次调用读的帖子越多，越能摊薄浏览器启动的开销，候选帖应该一次读完。
- 每个会话先加载一次首页，约等待 5 秒，再按 10 秒间隔请求数据；这是正常初始化，不需要先跑 `status` 或 `login`。后续帖子和翻页复用该网页。
- `--output`、`--raw` 写在子命令前。正常搜索返回 `source: site_search`，RSS 返回 `source: rss`；失败返回非零退出码和 `ok: false` JSON，不能当成零命中。

## 入口怎么选

- **查**：
  - 有关键词时用 `search`，默认按相关度排序。只有用户问「最近」时才加 `order:latest`，否则相关的帖子会被时间更新的冲到后面。
  - 想优先找标题命中的帖子，加 `in:title`。
  - 问「今天有什么」，用 `feed latest top/daily`；问某类话题的近况，用 `feed tag/<标签>`。RSS 只有约 30 条，覆盖不全。
- **逛**：先用 `feed` 读相关标签和 `top/daily` 找焦点，再用 `search` 和 `topic --all` 深挖。标签返回 404 或为空时，换同义标签，或者改用 `search`。

常用标签：`agent`、`claude-code`、`cursor`、`mcp`、`codex`、`copilot`、`openclaw`、`vps`、`oracle`、`vpn`、`机场`。

搜索语法（Discourse）：
- `after:2026-10-01`、`before:`：限定时间。
- `order:latest`、`order:likes`：按时间或点赞排序。
- `in:title`：只搜标题。
- `@用户名`：只搜某个作者。
- `tags:claude-code`、`category:<分类>`：限定标签或分类。

社区黑话：肥波 = Fable，佬 = 大佬。

## 受阻仍继续搜索

1. 站内遇验证、限流、未登录，或当前宿主没有脚本入口时，停止本站请求，直接使用宿主的 web 搜索 `site:linux.do/t/ <关键词>`。只传原问题需要的公开检索词；不把站内 `order:latest`、`in:title` 等操作符原样带过去。脚本 `fallback` 仅提供查询建议，不代表已经搜索。
2. 问最近情况时增加搜索时间范围，逐条核对发布时间。公开索引可能落后数月，不足以回答「今天」时直说缺口；不要拿旧帖填数。
3. 优先保留原始帖子链接。工具取得的正文、部分回复和索引片段分别说明；没有实时原文就不宣称读全或覆盖受限帖子。公开索引不足时交付已知结论和缺口，恢复站内会话后再补读。
4. 同一任务不因换词、换帖子或换匿名/登录会话重复撞验证。脚本记住验证状态并冷却 5 分钟；任务本身仍停止本轮站内读取，不等冷却一到就自动重试。

公开索引是可用的补充入口，不等同于站内搜索，也不保证绕过任何访问限制。无 web 工具时说明当前覆盖不足。

## 失败分类

| 现象 | 结论 | 下一步 |
|---|---|---|
| 依赖缺失、浏览器起不来、代理连不上 | 运行环境没就绪 | 核对 uv、Chrome 和代理配置，与 Cookie 无关 |
| 「Cloudflare 验证页」或 `error_type: challenge` | 被验证层拦住，判断不了登录状态 | 本轮转公开索引；要恢复时在执行脚本的同一机器运行 `login`（匿名读帖用 `login --anonymous`），由用户处理真正的交互；完成后用实际搜索/读帖验收 |
| 「not_logged_in」或「尚未登录」 | 会话没登录 | 先用公开索引；需要站内搜索时由用户 `login`，不复制 Cookie |
| 「限流冷却中」或 HTTP 429 | 触发限流，冷却时间已记录 | 停止这一批请求，至少等 5 分钟 |
| 某帖返回「登录后仍 404」 | 可能已删除、无权限或不存在，三者区分不了 | 汇报为读不到，不要猜原因 |
| 搜索成功但零命中 | 只说明这次查询没有结果 | 换词或放宽条件，不推断站内没有相关内容 |

## 会话与凭据

- 会话保存在 `~/.forum-browsing/linux-do`，所有宿主共用同一份登录、锁和限流状态。
- `anonymous-profile` 保存公开读取的浏览器状态，与 `chrome-profile` 的账号凭据隔离。固定同一代理配置，不轮换出口以重试验证。服务器已有 `linuxdo_display` / `linuxdo_headful` 配置时沿用，见 `setup.md`。
- 登录凭据只存在会话目录下的 `chrome-profile` 里，由 Chrome 自动轮换。不要从日常浏览器或旧文件复制 `_t`，也不要复制整个 profile：两份副本共用同一个服务端会话，轮换后会互相顶掉。需要换位置时，整体移动这个目录。
- 用户明确要求用自己日常的 Chrome profile 时，改用浏览器扩展连接那个 profile，在页面上核对账号后再搜索。扩展方式和脚本方式的登录状态互不证明。

Cloudflare 的验证通过状态由 `cf_clearance` 保存，期限由站点设置；它不解除限流，所以不能承诺永久免验证。依据：[Challenge Passage](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/challenge-passage/)。
