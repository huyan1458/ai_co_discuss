# Hacker News（news.ycombinator.com）

英文技术社区，帖子分两类：贴外链的 story，和 Ask HN / Show HN 这类自带正文的 story。评论是主要价值，常常比原文长。

## 访问方式

- **免登录、免浏览器**：用 Algolia 提供的 HN 公开搜索接口 `https://hn.algolia.com/api/v1`，匿名可用，返回 JSON，不需要 cookie。
- 因此本渠道只用标准库 `urllib`，不需要 Scrapling，也不在 `~/.forum-browsing/` 下建站点配置，没有 `login` / `status` 子命令。
- 该接口由 Algolia 托管，是 HN 官方推荐的搜索后端，但不是 `news.ycombinator.com` 域名本身；它挂掉或限流时可以退回 HN 官方 Firebase 接口 `https://hacker-news.firebaseio.com/v0/`（只给 ID 列表，正文要逐个取，成本高）。

## 命令

```sh
# 仅用 Python 标准库（macOS / Linux 用 python3；已装 uv 也可用 uv run）
# 搜索帖子（默认按相关度）
python scripts/hackernews.py search "yt-dlp" --limit 10

# 按时间排序
python scripts/hackernews.py search "local llm" --sort date

# 首页热榜
python scripts/hackernews.py feed top --limit 30

# 取一条讨论：条目 ID、站内链接、或外部链接（接口反查）
python scripts/hackernews.py topic 45358980 --depth 2 --max-posts 50
python scripts/hackernews.py topic "https://github.com/yt-dlp/yt-dlp/issues/14404"
```

## 接口

| 用途 | 接口 |
|---|---|
| 搜索（相关度） | `GET /search?query=<q>&tags=story&hitsPerPage=20&page=0` |
| 搜索（时间） | `GET /search_by_date?...` |
| 首页热榜 | `GET /search?tags=front_page` |
| 评论检索 | `GET /search?query=<q>&tags=comment` |
| 单条讨论全量树 | `GET /items/<id>` |
| 外部链接反查讨论 | `GET /search?query=<url>&tags=story&restrictSearchableAttributes=url` |

参数：`hitsPerPage` 最大 1000，`tags` 可取 `story` / `comment` / `front_page` / `author_<name>`。

## 输出与截断

全局选项 `--proxy`、`--output <文件>`、`--raw` 放在子命令前。代理读取顺序与 V2EX 相同。搜索页从 0 起，返回 query、page、source、has_more 和 topics；feed top 返回 feeds.top。列表 url 指向讨论，external_url 是原文。

topic 可接多个 ID 或链接。topics 中每帖的 posts 首项为正文，reply_to 指向父楼号，links 存正文外链。posts_count 包含根帖和接口返回的全部评论节点，read_count 是实际输出楼层数。限制 depth、max-posts 或 max-chars 造成省略时 complete=false。--raw 会附加完整原始响应，可配合 --output 写入文件。

## 实测记录（2026-11-26，匿名直连）

| 请求 | 结果 |
|---|---|
| `search?query=yt-dlp&tags=story&hitsPerPage=3` | `nbHits=117`；首条 id 45358980「Yt-dlp: Upcoming new requirements for YouTube downloads」，1244 分、611 评论 |
| `search?tags=front_page&hitsPerPage=3` | 返回当前首页帖，首条 50646108，1483 分、1294 评论，`_tags` 含 `front_page` |
| `search_by_date?query=local+llm&tags=story&hitsPerPage=2` | 按时间倒序返回 50646555 等，字段齐全 |
| `items/45358980` | 342 KB 完整嵌套树，根节点 `type=story`、`points=1244`、`text=null`、`children` 为 74 个一级评论 |
| `search?query=<github url>&restrictSearchableAttributes=url` | 精确命中 45358980，说明「贴链接查讨论」可用 |
| `search?query=rust&tags=comment` | 返回评论级命中，带 `comment_text` 和 `story_title` |

## 已知限制

1. **索引延迟**：新帖通常几分钟到十几分钟才进 Algolia；要即时首页可用 `tags=front_page`，它跟着 HN 首页变动。
2. **`items/<id>` 返回全量树**：热门帖一次 300 KB 以上，必须靠 `--depth` / `--max-posts` 截断，并把 `complete` 置为 false，不要整份塞进上下文。
3. **评论顺序是 ID 序**（近似发帖时间），不是 HN 页面上的排名序；要按分数看只能自己算，评论没有 points。
4. **已删除评论** `text` 为 `...`，`author` 仍存在。
5. **只有 story 有分数**，`评论的 reactions` 恒为 null，不要把评论分数字段当有效信息。
6. **不做连续重试**：遇 429/403 直接失败返回，由调用方退避；不换 IP、不换 UA。

