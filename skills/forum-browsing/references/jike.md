# 即刻

已验证登录后的搜索和读帖。status 通过一次需要登录的站内搜索核实会话，收到有效列表即判为已登录，跳转登录页或收到 401 时返回未登录。脚本读取网页自己发往 api.ruguoapp.com 的业务响应，无需导出 Cookie 或令牌。配置位于 ~/.forum-browsing/jike/。

## 调用

在技能目录运行以下命令。登录由用户在弹出的窗口中完成。

```powershell
uv run scripts/jike.py login
uv run scripts/jike.py status
uv run scripts/jike.py search SQLite
uv run scripts/jike.py topic <搜索返回的24位动态ID>
```

搜索只取首页的原创动态，详情读取正文和首屏评论。标题取动态首个非空行，1 楼是正文，随后按接口顺序列出评论。posts_count 为正文加站点报告的评论数，read_count 为本次返回的楼层数。2026-11-26 实测搜索 Claude 得到 20 条原创动态；动态 6b05b42638389f5993b48a36 共计 6 楼，首屏读取 4 楼，complete=false。出现 need_login 时先登录，429 时等待冷却。