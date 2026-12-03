# B 站

`scripts/bilibili.py` 把视频当帖子读：1 楼是简介，附带时长、播放、章节和带时间戳的字幕；后面的楼层是按热度排序的评论。搜索、元信息和评论走 B 站网页接口，字幕由 yt-dlp 取（它负责接口签名）。只取文字，不下载视频、不看画面；封面可以用 `cover` 取地址或下载。B 站是国内站，默认不走代理。

## 调用

```sh
uv run scripts/bilibili.py search 'Blender 入门' [--page N] [--order totalrank|pubdate|click|dm]
uv run scripts/bilibili.py topic BV14u41147YH 'https://www.bilibili.com/video/BV1xx411c7mD?p=3' [--all]
uv run scripts/bilibili.py cover BV14u41147YH [--save <目录>]
uv run scripts/bilibili.py status
uv run scripts/bilibili.py login      # 由用户在本机终端运行
```

| 命令 | 说明 |
|---|---|
| `search` | 每页 20 条；`--order` 依次为综合、最新、播放多、弹幕多。`posts_count` 是评论数加 1 |
| `topic <BV号/链接/b23.tv短链>...` | 一次最多 3 个；多 P 视频用链接里的 `?p=N` 指定分 P，默认 P1。默认读 20 条热门评论（含每条下的前几条回复），`--all` 读到 100 条；`complete` 恒为假 |
| `cover <BV号/链接/b23.tv短链>...` | 只取封面，不读字幕和评论，不需要登录。返回 `cover`（图片地址）；加 `--save <目录>` 时下载为 `目录/BV号.jpg`，路径在 `file` |
| `status` | `logged_in` 为真才能拿到字幕和完整评论 |
| `login` | 终端打印二维码，同时打开一张二维码图片；用户用手机 B 站扫码确认，会话存到 `~/.forum-browsing/bilibili/cookies.txt` |

`topic` 输出里视频特有的字段：`cover`（封面地址）、`duration`、`views`、`danmaku`（弹幕数）、`chapters`、`transcript_source`、`transcript`（每段约 20 秒，以 `[mm:ss]` 开头）。不提供 `feed`。

## 登录

不登录时能搜索、读简介，但评论只返回十几条，字幕多数拿不到（`note` 字段会提示）。需要字幕或评论时，请用户在本机终端运行 `login` 扫码，不要让用户把 Cookie 发到聊天。建议用小号。会话目录只允许当前用户访问；分享 Skill 时不要带上 `~/.forum-browsing`。

## 字幕

- 来源写在 `transcript_source`：`UP 主字幕` 是作者上传的，`AI 字幕` 是 B 站自动生成的，可能有同音字错误；`无字幕` 表示这个视频确实没有字幕轨；`未取得（原因）` 表示读取失败，其他字段照常返回。
- 字幕只代表作者说了什么。对着屏幕操作的教程里，字幕常常只有“这样点一下”，画面内容要看视频本身；结论依赖画面时注明“画面未看”。需要看画面时，装了 claude-video（`/watch`）就交给它；没装时按 `setup.md`「可选增强」说明可以安装。

## 失败分类

| 错误 | 说明与处理 |
|---|---|
| `network` | 已重试 3 次仍断开；直连 B 站偶发 SSL 断开，稍后再试 |
| `blocked` | 接口返回 -412/-352 风控；停止本站请求，过一段时间再试，不换 IP 或连续重试 |
| `login_required` | 接口要求登录；请用户运行 `login` |
| `not_found` | 视频不存在、已删除或当前账号不可见 |
| `bad_input` | 认不出 BV 号 |
| `qr_expired` / `timeout` | 扫码超时，重新运行 `login` |
