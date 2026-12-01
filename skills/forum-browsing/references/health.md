# 渠道体检

用户问“哪些站还能用”、某站连续失败、定时日报需要开跑前检查时使用。日常查询直接复用 sites.json。日报只检查本次依赖的站点，以免消耗其他站的预算。

## 选择检查范围

在技能目录运行（macOS / Linux 将 `python` 换为 `python3`；已装 `uv` 时也可用 `uv run`）：

```sh
python scripts/check.py
python scripts/check.py --site hackernews,v2ex
python scripts/check.py --site hackernews,v2ex --deep
```

快速模式沿用各站的环境、会话或公开入口检查。快速模式的 ready 只说明对应的检查项通过。深度模式通过站点脚本的正常入口检查环境、会话和数据，避免先跑一次同样会产生请求的 status。每站按顺序最多执行一次固定词搜索，再读首条结果一次；X 和小红书只搜一次。一个 CLI 命令可能包含多个底层 HTTP 请求，既有预算和限速继续生效。单个命令超时为 600 秒。首次下载依赖、启动浏览器、视频字幕和冷却会影响总耗时。

`--site` 的终端输出只列指定站点，缓存按站合并。全局 checked_at 是最近一次写入时间，不能用它推断其他站点也刚刚检查。指定站点或深度检查另记逐站时间。

## 判读

- `ready` 表示本次探测通过；`partial` 表示仅部分功能经验证；`unavailable` 表示探测失败或冷却。一次成功只覆盖探测的那条数据。
- 深度结果包含 search_ok、topic_ok、search_count、post_count、elapsed_seconds。null 表示没执行，false 表示执行失败。post_count 是实际返回的楼层数，含主帖。X 和小红书的 topic_ok 为 null。
- `cooldown` 表示已有冷却，remaining_seconds 是剩余秒数。按提示等待。遇到 challenge、blocked、rate_limited 时停止该站，按站点档案处理人工验证或等待时限。
- `not_logged_in`、`need_login` 或 `no_account` 时按 fix 检查会话；使用对应站点支持的登录、扫码或 Cookie 配置。busy 表示已有任务占用，等它完成。
- `empty_results` 表示固定探测词没有返回记录。invalid_output 表示缺少可用字段或可读内容，核对脚本和上游格式。timeout 表示命令超时，unavailable 或 session_error 时核对依赖、代理及上游状态。Arctic Shift 的 Cloudflare 1033 表示归档源站不可用，等待恢复。其他上游错误保留站点分类，按该站档案和 fix 处理。
- 缓存中已有冷却的站，快速、深度都直接跳过。避免改状态目录或清除 rate.json 来重复探测。

## 汇报

| 站点 | 状态 | 搜索 | 读帖 | 需要用户做的事 |
|---|---|---|---|---|
| 示例站 | partial | 通过，20 条 | 未执行，预算限制 | 无 |

失败时在对应格写明 error_type、剩余冷却时间或具体故障。只列本次实际检查的站点。
