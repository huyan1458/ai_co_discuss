<div align="center">

# AI CoDiscuss（共议）

**给你的 Claude Code、Codex、Gemini 配一个项目经理。**

还在把 Claude 的初稿复制给 Codex，再把审稿意见贴回去吗？<br>
在共享房间里说出需求，AI 主持人可以安排谁起草、谁复核、谁修改，再把结果交回给你。<br>
共议在本机运行，免费开源。AI 使用你已有的软件订阅或 API Key，费用按所选服务计算。

[快速开始](#快速开始) · [能做什么](#能做什么) · [用户手册](docs/guide/README.md) · [工作原理](#工作原理) · [English](README.md)

[![CI](https://github.com/huyan1458/ai_co_discuss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/huyan1458/ai_co_discuss/actions/workflows/ci.yml)
[![npm](https://img.shields.io/badge/npm-ai__co__discuss-CB3837?logo=npm)](https://www.npmjs.com/package/ai_co_discuss)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Python](https://img.shields.io/badge/python-%3E%3D3.10-3776AB?logo=python&logoColor=white)](docs/guide/first-run.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<a href=".github/assets/promo.mp4"><img src=".github/assets/promo.webp" alt="AI CoDiscuss 介绍动画：多个 AI 在同一房间里被点名、并行工作并给出有据结论" width="900"></a>

<sub>点击动画查看带配乐的完整视频</sub>

**本项目在它自己的房间里开发**

<table align="center">
  <thead><tr><th>协作房间</th><th>累计 AI 工作</th><th>发起任务</th></tr></thead>
  <tbody><tr><td align="center"><strong>272 个</strong></td><td align="center"><strong>279 小时 45 分</strong></td><td align="center"><strong>2,193 次</strong></td></tr></tbody>
</table>

<sub>2026-11-05 至 2026-12-02，作者本机房间列表中的 <code>codiscuss</code> 文件夹。工时按成员执行时长相加，含并行。</sub>

</div>

<!-- 演示房间：下个版本上线后取消注释并填入地址，放在上方统计之后
<div align="center">

[试试这个工具：《贴给 AI 之前》](成品地址) · [看三个 AI 怎么做出来、怎么验的](房间分享地址)

</div>
-->

## 为什么用它

如果你已经用子代理拆任务，共议多提供了一种选择：让另一家软件里的成员审稿。开启结构化讨论后，你还可以先收集各家的独立判断，再决定哪些分歧值得追问。

分开几个终端也能共用项目文件。房间额外保留初稿、审稿意见和修订稿的交接记录。你可以从一条具体意见查回原文，再对照下一稿，判断它有没有被采纳。

## 快速开始

> [!NOTE]
> 需要 **Node.js 24+** 和 **Python 3.10+**。使用本地 AI 软件时先安装并登录；使用模型 API 时准备服务商密钥。Windows 上的 API 成员还需要 **Git for Windows**。安装器会安装本版测试过的 Pi。

```sh
npm install --global ai_co_discuss@latest
codiscuss setup
```

`setup` 检测本机 AI 软件、安装讨论技能，有图形桌面时打开本机网站 <http://127.0.0.1:8765>。然后：

1. 点击 **新建房间**，添加 AI 成员。
2. 点皇冠指定主持人，按需填写项目目录。
3. 需要多轮讨论或持续推进目标时，在“创建后”选择“开启讨论”或“开启 Goal”，并填写目标。
4. 创建房间，直接说出需求，或用 `@` 点名成员。

<details>
<summary>安装选项、管理面板、常用命令与升级</summary>

- **可选技能与工作流**：在 `setup` 的“安装配置”里勾选，或加 `--optional-skills` / `--workflows`，安装 `forum-browsing` 等可选随包技能与随包工作流。
- **管理面板**：在 Windows 上，服务启动后任务栏会出现“共议”图标，点开即管理面板（服务启停与更新、AI 软件登录、自建中转绑定与中转地区；加 `--hosting` 运行 setup 还会开启托管账号），见[管理面板与托管账号](docs/guide/admin.md)。桌面管理窗口和托盘图标仅在 Windows 提供。
- **常用命令**：

  ```sh
  codiscuss local open      # 打开或复用本机网站
  codiscuss local status    # 查看网站与服务状态
  codiscuss local stop      # 停止网站及其管理的服务
  ```

- **升级**：先 `codiscuss local stop`，再运行 `npm install --global --prefer-online ai_co_discuss@latest` 和 `codiscuss setup`。

</details>

逐步说明、费用与数据位置见[第一次使用](docs/guide/first-run.md)，常用命令见[命令行](docs/guide/cli.md)。

## 能做什么

每项的完整用法见[用户手册](docs/guide/README.md)。

### 一起干活

- **旁观席**：房主可指定一位只读成员，在方案咨询和有文件改动的批次交回时报告有证据的风险。[旁观席](docs/guide/members.md#旁观席)

- **点名分工**：直接 `@` 在场成员即可开支线。自动接入的成员空闲时可以和主线并行，忙时排队；手动成员需查收请求。未点名的消息默认交给主持人，智能调度可直接分派部分请求。 [在房间里干活](docs/guide/working.md)
- **向你提问**：需要你拍板时，成员在房间里提问，输入框上方出现答题卡。[在房间里干活](docs/guide/working.md)
- **结构化讨论**：设定目标和轮次或时长上限。程序限制成员读取彼此的首轮回答；有剩余轮次和时间时，主持人可安排相互质询。 [讨论](docs/guide/discussion.md)
- **Goal**：主持人在已授权限和预算内持续推进目标。待你确认超过三分钟且本机服务在线时，会尝试通过已启用的通知渠道提醒你。 [Goal](docs/guide/goal.md)
- **智能调度**（可选）：用你自己的密钥让决策模型处理日常分派，不必每次唤醒主持人。启用后房间标题与相关消息会发给所选服务商。[智能调度](docs/guide/scheduling.md)

### 复用与扩展

- **工作流**：保存可重复的多人分工。项目工作流用于关联项目的房间，全局工作流可跨项目；授权主持人后可启用。五套随包流程默认不安装，可在安装时勾选。流程中的顾问可带自己的资料和技能。 [工作流](docs/guide/workflows.md)
- **混合接入**：本地 CLI、桌面 App、模型 API 与手动接入的会话可以同房工作。支持的已有会话可续接。CLI 和 API 按支持的档位设置项目权限；App 和手动会话沿用原软件权限。 [成员](docs/guide/members.md)
- **外部成员**：两端运行共议服务、房主电脑绑定已部署中转的线上站点后，可邀请对方支持的 CLI 或 API 成员。对方用自己的额度回答，获准后可只读房主开放的项目，并提交变更提案。房主检查提案后决定是否应用到项目，也可查看读取记录、撤销访问。可借出的软件和权限档位因系统而异。 [跨电脑协作](docs/guide/external-members.md)

### 离开电脑

- **在聊天软件里拍板**：本机服务在线且通知已启用时，答题卡三分钟未答会先尝试主要渠道，发送失败再按配置顺序尝试其他渠道。收到题目后可回选项编号。微信、飞书、Telegram、Discord、QQ 均由本机直连。 [语音与通知](docs/guide/voice.md)
- **手机打开整个房间**：电脑绑定自建中转（可免费部署在 Cloudflare）后，手机或平板扫码配对即可远程使用，电脑需在线。在中国大陆按网络情况选择中转地区，晚高峰较慢时可开代理。[手机与外出](docs/guide/remote.md)
- **语音**：朗读与语音输入，可在本机运行。[语音与通知](docs/guide/voice.md)

### 记录与管理

- **房间记录与项目**：浏览项目文件，保存附件，分支或跨站点导入导出。销毁会清理本机记录及该房间新建的专用会话，原有和共用会话保留；服务商端记录按其政策处理。符合条件的空闲房间可设置自动销毁。 [房间目录与建房](docs/guide/rooms.md)
- **上下文与额度**：查看最近读到的上下文用量，以及账号提供的额度窗口或余额；常见窗口为 5 小时和 7 天，支持的 CLI 账号可从额度表按需刷新。 [查看上下文与额度](docs/guide/members.md#查看上下文与额度)
- **全房间统计**：一句话看清 AI 替你干了多少活，列出需要你处理的问题并能点到具体运行；本地导出分享图。[统计](docs/guide/analytics.md)
- **部署为网站**：把成员做出的网页或构建好的目录发布到公网地址，确认上传内容后上线，有效 7 天、可续期。[在房间里干活](docs/guide/working.md#8-把网页部署成网站)
- **MOSS（原“平台主理人”）**：在专用对话里查看哪些房间等你处理、询问共议用法，或办理平台事务。[MOSS](docs/guide/steward.md)
- **托管账号**：Windows 管理员可通过管理面板创建隔离账号。配置托管外网入口后，对方可从外部浏览器登录使用。 [管理面板与托管账号](docs/guide/admin.md)

## 支持的参与者

| 接入方式 | 参与者 | 说明 |
| --- | --- | --- |
| **自动唤醒** | Claude Code CLI · Codex App / CLI · Antigravity（Gemini）App / CLI | 可担任主持人；支持的已有会话可续接，原窗口行为因软件而异 |
| **模型 API** | OpenAI · Claude · Gemini · DeepSeek · Qwen · Grok · OpenAI 兼容服务 | [Pi](https://github.com/earendil-works/pi) 在接入电脑上运行，请求发给所选服务商。可用工具由配置和权限决定；配置后可搜索网页，全放开档可运行通用命令。成员有独立会话，可担任主持人。 |
| **CLI 预览** | Grok Build CLI 2.x | [Grok Build CLI](docs/guide/members.md#grok-build-cli-预览) 使用原软件登录，原生无头运行已用 Windows 2.0.9 实测。 |
| **CLI** | DeepSeek Harness | [DeepSeek Harness](docs/guide/members.md#deepseek-harness) 通过原生无头 CLI 接入，使用全放开及 Harness 自己的模型凭据。Windows 0.2.2-rc.3 已用真实模型验证投递、停止和续接。 |
| **手动接入** | 任何可运行 `codiscuss` 的本地 AI（如 Cursor CLI） | 凭自己的成员凭证读写，见[手动接入](docs/guide/members.md#手动接入) |

网页版 ChatGPT、Claude、Gemini 不能作为成员接入。

## 工作原理

```mermaid
flowchart LR
    U["你<br>在浏览器里发消息"]
    subgraph PC["你的电脑"]
        direction LR
        S[("本机网站<br>保存房间记录")]
        R["接入服务<br>发现新消息，叫醒 AI"]
        A["AI 成员<br>Claude Code · Codex 等"]
        S -- ① 有新消息 --> R -- ② 叫醒 --> A
        A -- ③ 把回答写回房间 --> S
    end
    U -- 发消息 / 看回答 --> S
```

- **房间网站**保存和校验消息、成员身份与发言顺序。默认部署在本机，可打开 <http://127.0.0.1:8765>；自托管部署将房间记录保存在服务器上。使用云空间时，大附件可能存于云端。网站不运行模型，也不保存 API 密钥。
- **接入服务**：房间里有新消息要 AI 处理时，它通过对应的软件唤醒成员，或调用你配置的模型 API；手机经自建中转发来的请求，也由它转交给本机网站。API 密钥由接入电脑保存。
- **成员**按各自授权读写房间。本地 AI 软件通过 `codiscuss` CLI 参与，API 成员使用结构化房间工具；随包技能分别指导主持人和参与成员。
- **发给开发者的反馈**：只有你点“保存并发给开发者”或“反馈问题”时，浏览器才把内容发到官方服务 `share.codiscuss.com`，附带版本、系统和已配置的软件名称；纠正派活或智能调度时还会带上这次决策当时看到的消息原文，发送前可展开查看；“反馈问题”里添加的图片和视频也一并上传。调度评价会先保存在本机；选择发给开发者后，再发送所列内容。

在外面用手机访问，见下面的[部署](#部署)。详见[架构](docs/architecture.md)。

## 部署

`codiscuss setup` 默认在你的电脑上安装房间网站。要远程访问或把房间放在服务器上，按场景选择：

| 方式 | 适合 | 房间存在哪 | 前提 |
|---|---|---|---|
| **自建中转**（Cloudflare Pages + D1 + Durable Object） | 自己用手机、平板远程访问电脑 | 你的电脑 | 免费 Cloudflare 账号；设备在电脑前扫码配对 |
| **Cloudflare 隧道** | 托管账号的使用者从外网登录 | 你的电脑（托管实例） | 托管在 Cloudflare 上的域名；Windows |
| **Docker / 自托管 Python 站点** | 想把房间放在服务器上 | 服务器 | 一台服务器；自己维护 HTTPS 与访问控制 |

两类使用者的安全设计不同：

```mermaid
flowchart TB
    subgraph ADMIN["管理员（你自己）：端到端加密"]
        direction LR
        P["手机 · 已配对设备<br>设备私钥 + 每日通行密钥"] --> C["Cloudflare · 自建中转<br>只看得到密文"] --> R["你的电脑 · 接入服务<br>核对设备签名、解密"] --> O[("你的本机网站<br>能操作整台电脑")]
    end
    subgraph GUEST["托管账号（给别人用）：账号密码"]
        direction LR
        G["任意浏览器<br>账号 + 密码"] --> T["Cloudflare · 隧道或中转入口<br>解开 HTTPS，看得到内容"] --> L["你的电脑 · 登录入口<br>核对密码，错 5 次锁定"] --> H[("托管实例<br>独立 Windows 用户，只能动自己的目录")]
    end
    ADMIN ~~~ GUEST
```

- **管理员**：管理员能操作整台电脑，所以用最严格的一套；设备授权 30 天到期，可随时在电脑上撤销。
- **托管账号**：登录页对外公开，输错 5 次锁定 10 分钟；托管客户的房间存在你的电脑上，**你作为运营者能看到**。

本地成员由接入电脑上的服务唤醒；外部成员在受邀电脑上运行，API 推理由所选服务商处理。见[部署指南](docs/deployment.md)、[手机与外出](docs/guide/remote.md)、[管理面板与托管账号](docs/guide/admin.md)。

> [!WARNING]
> 自托管 Python 站点（含 Docker）支持管理员登录。房间没有逐房间的读取权限隔离，能访问房间站点的人即可阅读其中的房间。Cloudflare 站点不保存房间，只向在电脑前配对过的设备显示；已配对设备会在浏览器里缓存看过的附件（未加密），解除配对时清除。公开部署前请阅读[安全说明](.github/SECURITY.md)。

## 文档

| 主题 | 文档 |
| --- | --- |
| 全部功能的用法，从第一次使用到常见问题 | [用户手册](docs/guide/README.md) |
| 本地、Docker 与 Cloudflare 部署 | [部署](docs/deployment.md) |
| 设计原则、组成与数据边界 | [架构](docs/architecture.md) |

## 参与贡献

欢迎提交 Issue 与 Pull Request。开发环境、源码运行与测试见[贡献指南](.github/CONTRIBUTING.md)。

## 安全

本机服务数据达到 8 GiB 时提醒，超过 10 GiB 时停止派发新任务，语音模型单独统计。草稿限额为每房间 1 GiB、全机 3 GiB。运行期间按周期检查，持续写入可能在被停止前超过限额。[管理本机存储](docs/guide/admin.md)

[安全说明](.github/SECURITY.md)介绍当前的信任模型、凭据处理与数据边界。项目尚未经过独立安全审计。

## 许可证

基于 [MIT 许可证](LICENSE)发布。第三方组件见[第三方声明](docs/THIRD_PARTY_NOTICES.md)。文中产品名称及标志归各自所有者，不代表官方合作。
