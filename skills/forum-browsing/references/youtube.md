# YouTube

`scripts/youtube.py` 用 yt-dlp 把视频当帖子读：1 楼是简介，附带时长、播放、章节和带时间戳的字幕；后面的楼层是热门评论。只取文字，不下载视频、不看画面。代理沿用 `~/.forum-browsing/config.json`。

## 调用

```sh
uv run scripts/youtube.py search 'blender donut tutorial' [--page N]
uv run scripts/youtube.py topic jNQXAC9IVRw 'https://youtu.be/...' [--all]
uv run scripts/youtube.py status
```

| 命令 | 说明 |
|---|---|
| `search` | 每页 20 条，限第 1–5 页；翻页会重新取前面的结果。搜索结果没有发布时间和评论数 |
| `topic <链接或11位ID>...` | 一次最多 3 个；默认 20 条热门评论，`--all` 读到 100 条；`complete` 恒为假。一条半小时的视频约 30 秒 |
| `status` | 读一次探测视频，`verified: true` 才算可用 |

视频特有字段与 B 站相同：`duration`、`views`、`chapters`、`transcript_source`、`transcript`。不提供 `feed`。

## 字幕

- 优先作者上传的字幕（原语言 > 中文 > 英文），没有时用原语言的自动字幕，`transcript_source` 会写明是哪种。自动字幕没有标点或有识别错误，引用专有名词、数字时注明。
- 字幕只代表说了什么，画面内容要看视频本身；结论依赖画面时注明“画面未看”。需要看画面时，装了 claude-video（`/watch`）就交给它；没装时按 `setup.md`「可选增强」说明可以安装。

## 人机验证与 Cookie

默认匿名读取。如果报 `blocked`（YouTube 要求“Sign in to confirm you're not a bot”），停止本站请求，并请用户：
1. 在自己的浏览器登录 YouTube（建议小号），用 “Get cookies.txt LOCALLY” 一类扩展导出 `youtube.com` 的 Cookie（Netscape 格式）。
2. 把文件保存为 `~/.forum-browsing/youtube/cookies.txt`。脚本发现这个文件就会带上，`status` 里 `cookies: true`。

不要让用户把 Cookie 发到聊天，也不要从浏览器配置目录直接读取 Cookie。

## 失败分类

| 错误 | 说明与处理 |
|---|---|
| `blocked` | 人机验证或 412；按上一节处理，不连续重试 |
| `rate_limited` | 429；等一段时间再试 |
| `not_found` | 视频私有、已删除或地区不可见 |
| `login_required` | 会员或年龄限制视频，需要 Cookie |
| `network` | 代理或网络问题，核对代理配置 |
