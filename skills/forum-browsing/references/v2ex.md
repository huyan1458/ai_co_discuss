# V2EX

公开的 API v1 不需要登录，普通 HTTP 请求就能访问，所以用 `scripts/v2ex.py`。它只用 Python 标准库，命令和输出结构与 `linuxdo.py` 相同。V2EX 没有站内搜索接口，`search` 走第三方索引 sov2ex，收录可能滞后，结果里会标 `"source": "sov2ex 第三方索引"`。

## 调用

```sh
# 仅用 Python 标准库，macOS / Linux 用 python3；已装 uv 也可用 uv run
python scripts/v2ex.py <命令>   # 路径相对于本 Skill 目录
```

| 命令 | 说明 |
|---|---|
| `search '<查询>' [--page N] [--sort sumup\|created]` | 关键词搜索，每页 20 条，默认 `sumup`（按相关度排序）；问「最近」时用 `created`（按时间排序） |
| `topic <id>...` | 读正文和全部回复，V2EX 的回复接口一次返回全部，结果总是 `complete` |
| `feed hot latest node/<节点>...` | 热门（约 10 条）、全站最新、节点最新 |

- V2EX 没有点赞数和楼中楼信息，所以 `reactions`、`reply_to` 为空。
- 回复里的 `@用户名` 和 `#楼号` 留在正文文本中。

## 入口怎么选

- **查**：
  - 有关键词时用 `search`。
  - 问「今天有什么」，用 `feed hot` 加上相关节点。
  - 答案要看实际经验时，用 `topic` 读回复。
- **逛**：先用 `feed` 找焦点，再用 `topic` 读全帖。用回复里的新词再搜一次；回复里出现的 `v2ex.com/t/<id>` 链接是指向其他帖子的线索。

AI 方向的节点：`claude`、`openai`、`programmer`、`cursor`、`copilot`、`localllm`、`create`（分享创造）、`share`（分享发现）、`qna`（问与答）。

## 失败分类

| 现象 | 结论 | 下一步 |
|---|---|---|
| 「网络错误」（脚本已自动重试过一次） | 代理或网络没就绪 | 核对代理配置 |
| HTTP 403 或 429，附带额度重置时间 | 触发限流（按 IP 计，实测每段时间 600 次） | 等到重置时间再请求 |
| sov2ex 出错或零命中 | 只说明这次第三方索引没有结果 | 改用节点列表，或者换词再搜 |
