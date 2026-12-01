# 跳出论坛核实

论坛只能说明社区在讨论什么。项目到底能做什么、有没有人在用，要去源头核实。只在线索值得核实时才跳出论坛，做完就回到原来的问题。

## 信息源（按可靠程度排序）

1. **源码和仓库文件**：README、`package.json`、ARCHITECTURE 等文档，以及核心源文件。
2. **GitHub API**：用来找同类项目、比较 Stars 和最近活跃时间。
3. **包注册表**：npm、PyPI 的版本、依赖、体积；Docker Hub 的拉取量（`pull_count` 比 Stars 更接近真实使用量）、最后更新时间。GitHub 仓库很空的项目，实际代码可能只在镜像里。
4. **官网和文档**：API 能力、价格、限制。

优先以上源头。需要发现网页、补缺，或论坛被验证拦住时，可以使用宿主提供的 web 搜索，并用 `site:` 限定域名；不要为了搜公开索引再启动一个 Google/Bing 自动化浏览器。过去某次搜索质量差不代表所有引擎永久不可用。核对结果时间和原始出处，区分索引摘要与实际读到的原文。

## 常用请求

需要代理时，用 `~/.forum-browsing/config.json` 里的 `proxy`（和论坛脚本共用），没有配置就直接连。GitHub 匿名请求的限额很低，每两次之间间隔 1 秒左右，并且优先用英文关键词。

```powershell
$proxy = (Get-Content "$HOME\.forum-browsing\config.json" -Raw | ConvertFrom-Json).proxy
curl.exe -s -x $proxy -H 'Accept: application/vnd.github+json' 'https://api.github.com/search/repositories?q=<关键词>&sort=stars&per_page=10'
curl.exe -s -x $proxy 'https://raw.githubusercontent.com/<owner>/<repo>/HEAD/README.md'
curl.exe -s -x $proxy 'https://api.github.com/repos/<owner>/<repo>/git/trees/HEAD?recursive=1'
curl.exe -s -x $proxy 'https://registry.npmjs.org/<包名>/latest'
curl.exe -s -x $proxy 'https://pypi.org/pypi/<包名>/json'
curl.exe -s -x $proxy 'https://hub.docker.com/v2/repositories/<owner>/<image>'
```

## 汇报

- 把论坛里的说法和源头核实的结果分开写。比如「帖子说支持 X」和「README 确认支持 X」，要分别写清楚。
- 数字要附上取数日期。
