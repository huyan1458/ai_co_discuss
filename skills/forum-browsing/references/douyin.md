# 抖音

`scripts/douyin.py` 把视频当帖子读：1 楼是视频文案（含话题标签），后面的楼层是按热度排序的评论。脚本用独立 Chrome 配置打开正常网页，读取网页自己请求回来的 JSON（视频详情、评论、搜索），不自己构造接口请求。只取文字，不下载视频、不看画面；抖音网页不提供字幕。抖音是国内站，默认不走代理。

## 调用

```powershell
uv run scripts/douyin.py topic 7706992343294987539 'https://www.douyin.com/video/7710579674606341411' [--all]
uv run scripts/douyin.py search '咖啡'
uv run scripts/douyin.py status
uv run scripts/douyin.py login      # 由用户在本机运行，会弹出 Chrome 窗口
```

| 命令 | 说明 |
|---|---|
| `topic <ID/视频链接/v.douyin.com短链>...` | 一次最多 3 个，匿名可用。默认读 20 条评论，`--all` 滚动评论区读到 100 条；`complete` 恒为假。未登录时最多约 15 条（`note` 提示） |
| `search` | **需要登录**。打开视频搜索页，截获网页的搜索请求；截不到时退回读页面卡片（只有链接、文案、作者）。只有一页，约 10–30 条，`has_more` 恒为假 |
| `status` | 只看本工具 Chrome 配置里有没有登录 Cookie，不代表服务器认可；以 `search` 能否出结果为准 |
| `login` | 弹出可见 Chrome 窗口。未登录时：用户自己扫码或验证码登录，检测到登录 Cookie 后自动关闭。**已登录时：打开视频搜索页，用户在窗口里亲自完成验证码**；看到视频结果，或连续两轮（约 6 秒）没有验证码，就解除验证冷却并关闭。最长等 10 分钟 |

`topic` 输出里抖音特有的字段：`duration`、`collects`（收藏）、`shares`、`images`（图文帖的图片数，大于 0 时内容在图里，注明「附图未看」）、`author_sec_uid`；评论楼层带 `replies_count`，作者后括号里是 IP 属地。`views` 网页不给，为空。不提供 `feed`。

## 为什么截获网页请求

抖音的 `/aweme/v1/web/` 接口要求网页 JS 计算的签名和设备标识。实测在页面里自己 `fetch` 或 `XMLHttpRequest` 详情接口返回 `403 Blocked by ArgusSecurityPlugin Uifid Not Found`，评论接口返回空正文；而同一页面自己发出的详情、评论请求都正常返回。所以脚本只打开网页、监听响应，不伪造签名。这与 Linux.do「同页同源请求」不同，是抖音特有的做法。

## 登录

匿名能读视频文案和少量评论；搜索页匿名只显示登录框。需要搜索或更多评论时，请用户运行 `login`，不要让用户把 Cookie 发到聊天，也不要从日常浏览器复制。建议用小号。会话在 `~/.forum-browsing/douyin/chrome-profile`，目录只允许当前用户访问。

## 失败分类

| 错误 | 说明与处理 |
|---|---|
| `challenge` | 页面弹出滑块或安全验证；已冷却 30 分钟，期间命令直接停止。不自动拖滑块；用户愿意立即恢复时运行 `login`（已登录时会打开搜索页），在窗口里亲自完成。如果过验证后隐藏运行仍然反复弹验证，可在 `~/.forum-browsing/config.json` 设 `"douyin_headful": true`，改为可见窗口运行 |
| `not_logged_in` | 搜索需要登录，或搜索页出现登录框；请用户运行 `login` |
| `not_found` | 视频页没返回详情：已删除、仅登录可见，或网页改版导致没截到请求 |
| `bad_input` | 不是抖音链接或认不出视频 ID |
| `session_error` | 会话被其他任务占用、目录权限等本地问题 |

## 实测（2026-11-26，已登录）

- 登录后第一次 `search 咖啡`（隐藏运行）弹出验证码，冷却 30 分钟。
- 冷却结束后同样隐藏运行再搜一次：截获接口返回 16 条（标题、作者、点赞数）。所以上次更可能是新登录后首次搜索的一次性验证，不是隐藏运行一定会被识别；只有一个样本，不保证以后不再出现。
