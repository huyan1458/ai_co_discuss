# 微信公众号

`scripts/weixin.py` 分两条链路读取微信公众号内容：读已知文章链接（`topic`）优先直连 `mp.weixin.qq.com`（不走代理，无需登录）；关键词搜索（`search`）通过真实 Chrome 访问搜狗微信新版入口 `www.sogou.com/iweixin?tab=weixin_vertical`（沿用 `linuxdo.py` 的首页初始化 + 同源 `fetch`、持久会话、串行限速与冷却策略）。不提供 `feed`。

## 和论坛的不同

- **搜狗搜索入口已迁移**：旧版 `weixin.sogou.com/weixin?type=2` 目前返回空响应（`Content-Length: 0`）；首页表单已转向 `www.sogou.com/iweixin?tab=weixin_vertical`，结果直接携带永久链接 `mp.weixin.qq.com/s?...`，不再需要二次解析搜狗跳转链。
- **搜索只有一页，且存在关键词覆盖边界**：`iweixin` 每次最多返回 1 页（约 6–10 条，`has_more` 恒为 `false`）。实测经真实 Chrome 同源请求后，通用词与技术词（如 `Python` 9 条、`程序员` 9 条）均可匿名搜出结果；但部分英文/新词（如 `Claude Code`）在匿名检索下返回无结果，且连续无间隔请求（或直接用普通 HTTP 抓部分词）会触发「请登录后继续查看内容」或图形验证码。登录后能否扩大关键词覆盖范围尚待实测。
- **文章网页没有评论**：`topic` 直接抓正文（标题、公众号名、发布时间、代码段、外链与图片数），不返回评论区，`posts_count` 恒为 1。
- **国内站默认不走代理**：本机配置海外代理时，走代理访问搜狗微信更容易触发 `stgw` 空包或风控，因此本脚本默认直连；只在必要时显式传 `--proxy`。

## 调用

```sh
uv run scripts/weixin.py search 'Python'
uv run scripts/weixin.py topic 'https://mp.weixin.qq.com/s?__biz=...'
uv run scripts/weixin.py status
uv run scripts/weixin.py login              # 由用户在本机终端运行，在弹出的 Chrome 中登录搜狗
uv run scripts/weixin.py login --anonymous  # 仅恢复匿名搜狗搜索的验证码
```

| 命令 | 说明 | 是否需要登录 |
|---|---|---|
| `search '<查询>'` | 搜狗微信新版垂直搜索，最多 1 页（6–10 条），返回直链、公众号名、日期和摘要 | 匿名可用部分词，受限词需登录 |
| `topic <url>...` | 读取 1–5 篇公众号文章正文；直连优先，遇「环境异常」自动起 Chrome 等最多 15 秒放行 | 不需要 |
| `status` | 核实是否已建登录会话及搜狗登录态 | — |
| `login [--anonymous]` | 打开可见 Chrome 完成搜狗登录（或 `--anonymous` 只过验证码） | — |

## 入口怎么选

- **读单篇文章**：用户已给出 `mp.weixin.qq.com/s/...` 链接时，直接跑 `topic <url>`（无需启动 Chrome）。若本机另装了支持下载图文的单篇网页读取技能，也可按 `SKILL.md` 说明优先选用。
- **搜关键词**：先跑 `search '<词>'`。若返回 `not_logged_in` 请用户运行 `login`；若遇验证码冷却（`challenge`），按失败分类停用并改用其他渠道交叉印证；若返回 `topics: []`，换用更通用的中文词再搜一次（注意每轮检索有 10 秒串行间隔）。

## 失败分类

| 现象 | 结论 | 下一步 |
|---|---|---|
| `error_type: not_logged_in` | 搜狗对当前关键词要求登录后查看 | 请用户在本机终端运行 `uv run scripts/weixin.py login` 完成登录，不复制 Cookie |
| `error_type: challenge` | 触发搜狗图形验证码（已记 5 分钟冷却）或微信 15 秒环境异常未自动放行 | 停止本轮搜狗重试；要恢复搜狗匿名搜索请用户运行 `login --anonymous` |
| `error_type: rate_limited` | 返回 HTTP 429，已记录冷却时间 | 等冷却期结束后再试 |
| `error_type: not_found` | 文章已删除、违规或暂无法查看 | 如实汇报不可读 |
| 搜索正常返回但 `topics: []` | 搜狗提示「没有找到相关网页」 | 换用更通用的近义词，或登录后复测 |

## 会话与凭据

- 搜狗浏览器配置保存在 `~/.forum-browsing/weixin/chrome-profile` 与 `anonymous-profile`，跨宿主共用；`rate.json` 仅存请求时间与冷却期。
- 不导出或传递任何 Cookie 到聊天；分享 Skill 时不要带上 `~/.forum-browsing`。
