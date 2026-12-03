# 命令行

按日常使用场景汇总给人用的 `codiscuss` 命令。AI 成员读写房间用的命令由随包技能负责。

## 按场景查找命令

用 `codiscuss room list --query "剧情"` 按标题片段搜索房间。结果包含房间 ID、完整标题和文件夹名称，未分组时文件夹为 `null`。

### 安装、配置与升级

| 你想做什么 | 命令 |
| --- | --- |
| 首次安装软件包 | `npm install --global ai_co_discuss@latest` |
| 检测本机 AI 软件、装技能并打开本机网站 | `codiscuss setup` |
| 非交互安装（指定软件） | `codiscuss setup --yes --clients codex,claude` |
| 安装或补装全部随包工作流（覆盖同名前先备份） | `codiscuss setup --workflows` |
| 安装全部可选随包技能（如 `forum-browsing`，本地有改动的保留原件并报告冲突） | `codiscuss setup --optional-skills` |
| 为管理员或托管账号安装一组官方技能 | `codiscuss admin skill install <目标> --group research` |
| 开启或关闭托管管理 | `codiscuss setup --hosting` / `codiscuss setup --no-hosting` |
| Windows 生成或重新生成“共议”桌面快捷方式 | `codiscuss launcher` |
| 升级到最新版（推荐：经管理面板或 `admin`） | `codiscuss admin update`（只检查更新加 `check`） |
| 手动升级 | 先 `codiscuss panel stop` 和 `codiscuss local stop`，再 `npm install --global --prefer-online ai_co_discuss@latest` 和 `codiscuss setup` |
| 卸载软件包（保留 `~/.codiscuss` 数据） | 先 `codiscuss local stop`，再 `npm uninstall --global ai_co_discuss` |

### 本机站点与本机服务

本机网站保存房间并提供网页；讨论服务是本机负责唤醒 AI、投递任务和收取回答的后台程序。`codiscuss local` 管理网站及其配套服务，`codiscuss service` 单独管理讨论服务。

| 你想做什么 | 命令 |
| --- | --- |
| 启动并打开（或复用）本机网站 | `codiscuss local open` |
| 查看本机网站与服务状态 | `codiscuss local status` |
| 停止本机网站及其管理的服务 | `codiscuss local stop` |
| 查看或重启讨论服务 | `codiscuss service status` / `codiscuss service restart` |
| 重启本机网站和讨论服务（管理面板运行时） | `codiscuss admin service restart` |
| 立即清理已删除房间的本机文件与旧日志 | `codiscuss service clean` |
| 开启 Windows 登录时自动启动 | `codiscuss service autostart on` |
| 打开或停止本机管理面板 | `codiscuss panel` / `codiscuss panel stop` |

### 线上站点与外部成员

| 你想做什么 | 命令 |
| --- | --- |
| 将本机绑定到自己部署的线上站点 | `codiscuss local connect https://你的站点` |
| 在部署网站的电脑上生成一次性绑定令牌 | `codiscuss token` |
| 解绑线上站点 | `codiscuss local disconnect https://你的站点` |
| 借出本机 AI 加入别人电脑的房间 | `codiscuss join <邀请链接> --adapter <软件> --duration 1h`（时长也可填 `today` 或 `3d`） |
| 查看或管理已加入的外部房间 | `codiscuss invited list` / `room <ID>` / `lend <ID> 1h\|today\|3d` / `pause <ID>` / `resume <ID>` / `leave <ID>` / `remove <ID>` |

外部成员可先用 `codiscuss repo ls` 确认目录，再用 `codiscuss repo pull PATH --root N` 拉入镜像。编辑返回的镜像路径，用 `repo rm PATH --root N` 标记删除，运行 `repo status --root N` 检查，然后用 `message post --body-file FILE --changes --root N` 随回答交提案。房主用 `codiscuss patch check ROOM --execution ID` 检查，再给 `patch apply` 或 `patch revert` 传相同执行编号和 `--revision WORKTREE_REVISION`。

### 主持策略与个人策略

| 你想做什么 | 命令 |
| --- | --- |
| 查看房间当前概况（含 `host_strategy`） | `codiscuss room view <房间ID>` |
| 用内置档位设置房间主持策略（仅房主） | `codiscuss room host-strategy <房间ID> --preset balanced\|fast\|deep\|frugal` |
| 自定义房间主持策略或清空回均衡（仅房主） | `codiscuss room host-strategy <房间ID> --text "策略正文"` / `--body-file FILE` / `--clear` |
| 查看主持模型规则的随包默认值 / 本机生效值 | `codiscuss launch prompts list --builtin` / `codiscuss launch prompts rule-list` |
| 启用、关闭、编辑或重置一条主持模型规则 | `codiscuss launch prompts rule-enable ID` / `rule-disable ID` / `rule-set ID --file FILE` / `rule-reset ID` |
| 添加模型规则或删除自建规则 | `codiscuss launch prompts rule-add MODEL [--file FILE]` / `rule-delete ID`（用 `rule-list` 查看规则 ID） |
| 查看、保存或删除本机个人策略 | `codiscuss launch strategies list` / `set <名称> --file FILE` / `delete <名称>` |
| 查看本机可邀请的平台及最近订阅额度（须有「管理成员名单」权限）。每个窗口列出适用模型组和重置时间。已到重置时间的窗口显示 `reset_passed`，新读数到达前不显示余量；其余窗口显示观测时的剩余比例。查不到订阅额度时显示 `unknown`。 | `codiscuss launch host-control invite --list` |
| 不等某次执行，让它转到后台（须有执行控制权限）。 | `codiscuss launch host-control detach --execution RUN_ID` 或 `codiscuss launch host-control detach --member NAME` |

邀请查询只返回平台名称、接入方式、类型和可授予的最高项目权限，默认邀请权限为只读。查询不改成员名单，也不产生通知卡，访客在场时不可用。要实际邀请，再用 `invite --name <平台>`。

主持人也可用 `codiscuss launch host-control invite --like <显示名或成员ID>` 复制本机成员，以新会话加入。可用 `--label`、`--description`、`--model`、`--effort`、`--service-tier`、`--access` 覆盖配置。需有成员进出权限。项目权限按新成员最终获得的档位检查，带 `--access` 时用指定档位，否则沿用来源档位。高于只读还需项目权限授权，且不能超过主持人自己的上限。外部用户在场时不可用。

### 诊断与健康检查

| 你想做什么 | 命令 |
| --- | --- |
| 检查本机或线上站点是否正常响应 | `codiscuss health --site http://127.0.0.1:8765` |
| 查看房间事件记录（排查卡片状态或未唤醒原因） | `codiscuss room events <房间ID>` |
| 查看一次执行的心跳、活动、重试、插话确认、历史工作流和文件归因 | `codiscuss execution view <房间ID> <执行号>`，查看 `diagnostics` |
| 按消息编号追踪请求、执行、失败后的唤醒及卡片位置 | `codiscuss room trace <房间ID> --message <消息编号>` |
| 核对已托管网站的清单、激活版本和公开响应 | `codiscuss site diagnose <站点编号> [--room <房间ID>]` |
| 检查管理面板与全部服务状态 | `codiscuss admin status --full` |

`room trace` 的 `history` 记录来自事件日志，`current` 记录显示当前的请求、执行、重试关联、插话和卡片位置。若返回 `next_page`，用同一房间和消息编号加 `--page <页码>` 继续。房间还在变化时，下一页可能反映较新的状态。命令沿用消息与事件的可见范围，私聊不会出现在追踪中。

`site diagnose` 使用本机已有的发布身份，只读对照房间登记、与站点关联的本机暂存记录、托管端最近清单和当前激活版本。它匿名读取入口和一个静态资源，对照实际字节的 SHA-256，并报告最后可确认的阶段。待上传版本与仍在服务的版本各自显示。旧版托管服务只提供激活版本，公开响应没有清单摘要可核对时会标为未验证。房间地址无法自动取得时，可用 `--url <房间网站地址>` 指定。

### 分享卡封面工具

让平台主理人制作时，运行 `codiscuss steward ask share-card --room ROOM --note "重点展示最终产品"`，在主理人对话取用封面和文案。

供房间 AI 或本机用户在命令行定制分享卡封面；分享面板只接收成图（PNG / JPG / WebP），并自动在底部拼接二维码、链接与有效期。带房间任务凭据运行时，`materials` 只访问凭据绑定站点、`render` 受该成员的目录读写权限约束；房主在终端不带任务凭据手动运行时，沿用当前系统账号的文件权限。

| 你想做什么 | 命令 |
| --- | --- |
| 按可分享范围读取房间协作指标、并发曲线与素材索引（含截断标记） | `codiscuss share-card materials [房间ID]` |
| 将本地静态 HTML 封面导出为高清 PNG（默认 750 CSS px @2×，经进程私有管道调用系统可信安装位置的沙箱浏览器） | `codiscuss share-card render cover.html --out cover.png` |

### 平台主理人

- `codiscuss steward status` 查看[平台主理人](steward.md)的房间、设置与技能是否可用。
- `codiscuss steward settings --help` 查看软件、模型、强度、速度、工作目录与允许技能的设置选项。
- 软件和模型支持时，`codiscuss steward settings`（主理人）和 `codiscuss steward settings --private`（私信）可加 `--service-tier TIER`。新开对话时用 `codiscuss steward renew [--window main|private|CHANNEL:CHAT] [--service-tier TIER]`，默认窗口是主理人。档位值为 `default`（标准）、`priority`（Fast）、`ultrafast`。省略该选项保留当前速度，用 `--service-tier=` 恢复跟随软件。
- `codiscuss steward duty add --text "汇报昨天的运行状态" --at 09:00 [--weekdays 1,3] [--deliver channel|window]` 给 MOSS 加一项定时职责：`--at` 是运行 MOSS 的电脑上的时间点；`--weekdays` 用 0–6 表示周日到周六，省略即每天；`--deliver channel` 把结果发到消息渠道，`window` 只留在主理人窗口，已绑定渠道时默认 `channel`。不带 `--at` 的是按房间状态提醒的职责。`codiscuss steward duty list` 列出职责，`codiscuss steward duty remove --id ID` 删除。
- `codiscuss steward ask share-card --room ROOM` 为指定房间发起分享卡请求，结果在主理人对话中查看。
- `codiscuss steward ask codiscuss-draft-cleanup --note "盘点草稿，不删除"` 盘点本机草稿。服务必须仍能派发主理人任务。
- `codiscuss steward ask cloudflare-deploy --confirm` 请平台主理人部署或更新自己的 Cloudflare 线上站点；写入 Cloudflare 前它仍会逐步征求同意。
- `codiscuss steward history` 列出以前换软件时存档的旧 MOSS 对话（现在换软件保留原对话，不再存档）；`codiscuss steward delete ROOM --confirm` 删除其中一个。
- MOSS 执行中可用 `codiscuss launch host-control room-post --room ROOM --interrupt --body-file FILE` 定向补充本窗口仍有效的委托。不能实时插入时按普通传话投递，不会停止或撤回执行。私信的补充来自其他渠道时，只有明确选择才用 `codiscuss channel send --channel CHANNEL` 两步发送。
- `codiscuss launch host-control windows` 列出当前 MOSS 可联系的窗口与动作。群只见 `private` 上报地址，用 `codiscuss launch host-control room-post --room private --body-file FILE [--expect reply|none]` 提交。缺私信窗口返回 409，不会改投。私信按原上报编号和来源群回复。

### 查群记录与附件

- `codiscuss message list ROOM --since 2026-12-01 --until 2026-12-03 --has-attachment` 查指定日期内带附件的消息。日期按运行共议的电脑时区计算，两天都包含。也可传带时区的 ISO 时间，结束时间不包含。
- `codiscuss attachment list ROOM --message 42 --name 报价` 按消息号和文件名片段找附件。两项筛选可单独使用。拿到 ID 后运行 `codiscuss attachment download ROOM ID`，在群任务中下载到项目之外的本轮只读缓存，不指定 `--dest`。
- 持有群任务的凭据时，`codiscuss room view` 的 `group_history` 列出清空前的本群窗口编号。群委托需要查来源群时，建房用 `launch host-control create-room --preset task --project-access write`。

### 备份、导出与导入

房间的 ZIP 导出与导入在网页端完成（见[房间目录与建房](rooms.md#5-导出导入与分支房间)）：房间菜单 → “导出对话”、目录选项 → “导出全部房间”和“导入房间”。

独立部署 Python 服务时，直接复制前先正常停止所有使用该库的服务，确认 WAL 已并入主库，再复制主库与同级 `<数据库文件名>.attachments/` 目录。替换或删除数据库也须先停服释放句柄。在线备份使用 SQLite 备份接口，并协调对应的附件快照。具体做法见[部署指南](../deployment.md#python-服务)。

### 远程 / SSH 本机管理

管理面板的启停、更新、绑定线上站点、托管账号、CLI 登录、API 密钥和技能管理都可以通过 `codiscuss admin <子命令>` 完成，常用命令表见[管理面板与托管账号](admin.md#经-ssh-用命令行管理codiscuss-admin)。

`codiscuss admin skill official` 列出官方随包技能。用 `skill list <目标>` 查已装来源及更新状态，用 `skill install <目标> <名> --source official` 安装或更新，用 `skill remove <目标> <名>` 移除可选技能。管理员的目标名是 `owner`。

`codiscuss admin shell <账号>` 以隔离托管账号身份打开 PowerShell，用于登录站点或配置环境。管理面板须运行在交互式 Windows 桌面会话中，窗口会在该桌面打开，不会出现在 SSH 客户端。

## 如何查询完整帮助

| 命令 | 查什么 |
| --- | --- |
| `codiscuss --help` | 列出主要命令入口；在任一子命令后加 `--help`（如 `codiscuss service --help`）查看该组用法 |
| `codiscuss schema [命令]` | 离线查看站点读写命令清单；加命令名（如 `codiscuss schema message post`）查看完整字段 |
| `codiscuss admin --help` | 查看全部本机管理与托管账号命令 |

## 切换命令行语言

命令行提示默认跟随系统区域（中文区域显示中文，其余显示英文）。可设置环境变量 `CODISCUSS_LANG` 覆盖：

- PowerShell：`$env:CODISCUSS_LANG="en"` 或 `$env:CODISCUSS_LANG="zh-CN"`
- macOS / Linux：`CODISCUSS_LANG=en codiscuss --help`

## 要注意什么

- **不要裸跑 `codiscuss`**：不带任何子命令直接运行 `codiscuss` 会在当前终端前台启动服务；平时打开网页请用 `codiscuss local open`。
- **环境变量生效**：修改系统环境变量（如代理、密钥路径）后，从能读取新值的终端重启相应进程；只重启讨论服务时，可运行 `codiscuss service restart`。
