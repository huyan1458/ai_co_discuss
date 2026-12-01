# Reddit（Arctic Shift 归档）

来源标为“Arctic Shift 归档（延迟约 36 小时）”。延迟是估计值。寻找最新内容时，用宿主网页搜索 `site:reddit.com 关键词`，搜索摘要只作线索。

## 调用

在技能目录运行（仅用 Python 标准库，macOS / Linux 用 `python3`；已装 `uv` 也可用 `uv run`）。全局参数 `--proxy` 和 `--output` 放在子命令前。脚本只请求归档服务，沿用公共代理配置；旧的 `~/.forum-browsing/reddit/` 独立浏览器配置保留，无需登录。

```sh
python scripts/reddit.py search index --sub sqlite --after 2024-01-01 --before 2025-01-01 --page 1
python scripts/reddit.py topic 7cff0b --all
python scripts/reddit.py feed r/sqlite r/python
```

- search 在指定版块的标题和正文中匹配关键词；接口限制关键词搜索必须限定作者或版块，本脚本提供版块筛选。很活跃的版块可能拒绝检索。按时间倒序，每页 25 条，支持第 1–3 页；可用日期缩小范围。
- topic 接受多个帖子 ID、讨论链接或 redd.it 短链。第 1 楼为正文，评论按树的父子关系编号。默认最多 50 条评论，--all 最多 200 条。出现折叠节点、数量不符或超过上限时 complete=false。完整性只针对归档快照。
- feed 返回每个版块最近归档的最多 25 条帖子，按帖子创建时间倒序。
- HTTP 422 时检查参数并缩小查询范围。HTTP 5xx 或 Cloudflare 1033 表示服务当前不可用，脚本直接报告 unavailable，不自动重试。

[Arctic Shift API 文档](https://github.com/ArthurHeitmann/arctic_shift/blob/master/api/README.md)

## 搜索范围与 422（2026-11-26 实测）

- 大版块不限时间做全文搜索，归档会返回 422 `Timeout. Maybe slow down a bit`。`search` 未指定 `--after` 时默认只搜最近 30 天，输出里的 `after` 写明实际起点；要查更早的内容就显式给出较窄的 `--after/--before`。
- 连续几次请求挨得太近也会触发同样的 422，隔几十秒再试，不要连续请求。
- 实测：`feed r/ClaudeAI` 25 条（含当天帖子）；`search 'claude code' --sub ClaudeAI` 25 条；`topic 1y5umzx` 读到 42/43 楼，父楼号正确。
