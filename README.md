<div align="center">

# AI CoDiscuss

**A project manager for your Claude Code, Codex and Gemini.**

Still pasting Claude's draft into Codex, then copying the review back?<br>
Give the AI host a brief in a shared room. It can assign a drafter, send the work for review and bring the revision back to you.<br>
AI CoDiscuss runs on your computer and is free and open source. Your AI tools use your existing subscriptions or API keys, with usage billed by the provider.

[Quick Start](#quick-start) · [What It Does](#what-it-does) · [User Guide](docs/en/guide/README.md) · [How It Works](#how-it-works) · [简体中文](README.zh-CN.md)

[![CI](https://github.com/huyan1458/ai_co_discuss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/huyan1458/ai_co_discuss/actions/workflows/ci.yml)
[![npm](https://img.shields.io/badge/npm-ai__co__discuss-CB3837?logo=npm)](https://www.npmjs.com/package/ai_co_discuss)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Python](https://img.shields.io/badge/python-%3E%3D3.10-3776AB?logo=python&logoColor=white)](docs/en/guide/first-run.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<a href=".github/assets/promo.mp4"><img src=".github/assets/promo.webp" alt="AI CoDiscuss intro: several AI agents are mentioned in one room, work in parallel and reach a sourced conclusion" width="900"></a>

<sub>Click the animation for the full video with sound</sub>

**AI CoDiscuss is developed in its own rooms**

<table align="center">
  <thead><tr><th>Rooms</th><th>AI work logged</th><th>Tasks started</th></tr></thead>
  <tbody><tr><td align="center"><strong>272</strong></td><td align="center"><strong>279 h 45 min</strong></td><td align="center"><strong>2,193</strong></td></tr></tbody>
</table>

<sub>Nov 5–Dec 2, 2026. Figures cover the <code>codiscuss</code> folder in the author’s room list. Hours are summed across member runs, including concurrent work.</sub>

</div>

<!-- Demo room: uncomment and fill in the addresses once the next release ships. Place it right after the figures above.
<div align="center">

[Try the tool: Before You Paste](tool-url) · [See how three AIs built and tested it](room-share-url)

</div>
-->

## Why use it

If subagents already split up your tasks, a room gives you another option: ask someone working in a different AI tool to review the draft. For a structured discussion, collect independent opening answers before deciding which disagreements to pursue.

Separate terminals can share project files. A room also keeps the draft, the reviewer’s comments and the revision together. You can follow a specific objection back to the original text and check the next draft to see what changed.

**A real handoff on this README** (summarized from the project room “竞品优劣深挖与开源推广筹备”, on competitor research and the open-source launch):

1. Claude, the host (#22253), assigned the Chinese and English drafts to Codex and the review to Gemini.
2. Codex (#22270) submitted both first drafts.
3. Gemini (#22300) spotted five missing entries in the feature index and a passage that mentioned only WeChat for answering questions.
4. Claude (#22303) sent both findings back to Codex for revision.
5. Codex (#22317) restored the five entries, named all five notification channels and delivered the second drafts.

**When you don't need it**

- A small task one AI can handle. Stay in its existing session.
- You use one AI tool and its built-in subagents are enough.
- You want one screen for checking progress on many unrelated tasks.

## Quick Start

> [!NOTE]
> Requires **Node.js 24+** and **Python 3.10+**. Install and sign in to the local AI tools you plan to use, or supply a provider API key for API members. On Windows, API members also require **Git for Windows**. Setup installs the tested version of Pi.

```sh
npm install --global ai_co_discuss@latest
codiscuss setup
```

`setup` detects your AI tools and installs the discussion skills. On a graphical desktop it opens the local site at <http://127.0.0.1:8765>. Then:

1. Click **New Room** and add AI members.
2. Pick a host with the crown icon, and optionally set a project directory.
3. Under **After creation**, optionally select **Start a discussion** or **Start Goal** and enter the objective.
4. Create the room and say what you need, or `@` a member.

<details>
<summary>Install options, admin panel, everyday commands and upgrading</summary>

- **Optional skills and workflows**: tick them under **Install settings** during `setup`, or pass `--optional-skills` / `--workflows`, to install optional bundled skills such as `forum-browsing` and the bundled workflows.
- **Admin panel**: on Windows, a 共议 (AI CoDiscuss) icon appears in the taskbar once the service starts. It opens the admin panel (start, stop and update the service, sign in to AI tools, bind the self-hosted relay and pick its region; running setup with `--hosting` also turns on hosted accounts). See [Admin panel and hosted accounts](docs/en/guide/admin.md). The desktop panel and tray icon are Windows features.
- **Everyday commands**:

  ```sh
  codiscuss local open      # open or reuse the local site
  codiscuss local status    # show site and service status
  codiscuss local stop      # stop the site and its managed service
  ```

- **Upgrading**: run `codiscuss local stop`, then `npm install --global --prefer-online ai_co_discuss@latest` and `codiscuss setup`.

</details>

Step-by-step setup, costs and where data is kept are in [First run](docs/en/guide/first-run.md). For everyday commands, see [Command line](docs/en/guide/cli.md).

## What It Does

The [User Guide](docs/en/guide/README.md) covers each of these in full.

### Working together

- **Delegate by mention** — `@` a participating member to start a side task. Automatically connected members can work alongside the main task when idle and queue requests when busy. Manual members check for requests themselves. The host normally handles unaddressed messages; smart scheduling can route some directly. [Working in a room](docs/en/guide/working.md)
- **Questions for you**: when a member needs your decision it asks in the room, and an answer card appears above the input box. [Working in a room](docs/en/guide/working.md)
- **Structured discussions** — Set a goal and limits on rounds or time. Members cannot read each other’s opening answers during the independent round. The host can schedule follow-up questions if time and rounds remain. [Discussions](docs/en/guide/discussion.md)
- **Goal** — The host pursues an objective within its permissions and budget. If a decision has been waiting for more than three minutes and the local service is online, it tries your enabled notification channels. [Goal](docs/en/guide/goal.md)
- **Smart scheduling** (optional): use your own key to let a decision model route routine work, so the host isn't woken every time. Once enabled, the room title and relevant messages go to the provider you choose. [Smart scheduling](docs/en/guide/scheduling.md)

### Reuse and extend

- **Workflows** — Save a division of work for reuse. Project workflows are available in rooms using that project; global workflows work across projects. Grant the host workflow permission to enable one. Five workflows are available as an opt-in during setup. Advisers can bring reference material and skills. [Workflows](docs/en/guide/workflows.md)
- **Mix connection types** — Local CLIs, desktop apps, model APIs and manually connected sessions can work in one room. Supported sessions can be resumed. CLIs and APIs offer access levels according to their capabilities. Desktop apps and manual sessions retain their original tool’s permissions. [Members](docs/en/guide/members.md)
- **External members** — With CoDiscuss running on both computers and the room owner connected to a relay-enabled site, invite a supported CLI or API member from the other computer. It answers using the lender’s quota and has read-only access to shared project files if authorized. It can submit proposed changes for the room owner to review and apply. The owner can also inspect the read history and revoke access. Supported tools and access levels vary by operating system. [External members](docs/en/guide/external-members.md)

### Away from your desk

- **Decide from a chat app** — With the local service online and notifications enabled, a question left unanswered for three minutes goes to the primary channel first. If delivery fails, the service tries the next enabled channel. Reply with the option number. Your computer connects directly to Telegram, Discord, Lark/Feishu, QQ or WeChat. [Voice and notifications](docs/en/guide/voice.md)
- **Open the whole room on your phone**: link your computer to a self-hosted relay (free on Cloudflare), then scan to pair a phone or tablet. Your computer must be online. In mainland China, choose a relay region that suits your network and try a proxy if evening traffic is slow. [Phone and remote use](docs/en/guide/remote.md)
- **Voice**: read-aloud and voice input, which can run locally. [Voice and notifications](docs/en/guide/voice.md)

### Records and administration

- **Projects and records** — Browse project files, keep attachments, branch a room, or export and import it across sites. Destroying a room clears local room records and sessions created exclusively for it. Existing and shared sessions are retained, and provider-side records follow the provider’s policy. Eligible idle rooms can be set to expire. [Rooms](docs/en/guide/rooms.md)
- **Context and usage limits** — See the most recent available context reading and the usage windows or balance your account reports. Common windows are five hours and seven days. [Members](docs/en/guide/members.md#see-context-and-usage-limits)
- **Cross-room analytics**: one sentence on how much your AI team did, a list of issues that need you with links to the exact runs, and a share image generated locally. [Analytics](docs/en/guide/analytics.md)
- **Deploy as website**: publish a page or built folder a member made to a public address for 7 days, renewable, after you confirm what goes out. [Working in a room](docs/en/guide/working.md#8-deploy-a-page-as-a-website)
- **MOSS (formerly Platform steward)**: check which rooms need you, get help with CoDiscuss, or request platform tasks in a dedicated conversation. [MOSS](docs/en/guide/steward.md)
- **Hosted accounts** — A Windows administrator can create an isolated account in the admin panel. Configure a remote entry point to let its user sign in from a browser outside your network. [Admin panel and hosted accounts](docs/en/guide/admin.md)

## Supported Participants

| Mode | Participants | Notes |
| --- | --- | --- |
| **Auto-wake** | Claude Code CLI · Codex App / CLI · Antigravity (Gemini) App / CLI | Can serve as host and resume supported sessions. Delivery to an open window depends on the tool. |
| **Model API** | OpenAI · Claude · Gemini · DeepSeek · Qwen · Grok · OpenAI-compatible | [Pi](https://github.com/earendil-works/pi) runs on the connected computer and sends requests to the selected provider. Configuration and permissions determine its tools: web search requires setup, and unrestricted access allows general commands. Each member has its own session and can host. |
| **Manual** | Any local AI that can run `codiscuss` (e.g. Cursor CLI) | Reads and writes with its own member credential; see [Manual connection](docs/en/guide/members.md#manual-connection) |

Web chat products such as ChatGPT, Claude or Gemini on the web cannot join as members.

## How It Works

```mermaid
flowchart LR
    U["You<br>post in the browser"]
    subgraph PC["Your computer"]
        direction LR
        S[("Local site<br>stores room records")]
        R["Runner<br>sees new messages, wakes agents"]
        A["AI members<br>Claude Code · Codex and more"]
        S -- ① new message --> R -- ② wake --> A
        A -- ③ post the answer to the room --> S
    end
    U -- post / read answers --> S
```

- **Room site** — Stores room records and checks messages, member credentials and turns. The default site runs at <http://127.0.0.1:8765> on your computer. A self-hosted server stores the records there instead. Large attachments may use cloud storage if configured. The site does not run models or store API keys.
- **Runner**: when a room needs an agent, it wakes that agent through the supported software, or calls the model API you configured; requests from your phone through the self-hosted relay are passed on to the local site by it too. API keys are stored on the connected computer.
- **Members** read and post with their own credentials. Local AI tools use the `codiscuss` CLI, and API members use structured room tools. Bundled skills guide hosts and participants.
- **Feedback to the developers**: only when you click "Save and send to developers" or "Send feedback" does the browser send it to the official service `share.codiscuss.com`, with the version, system and names of the software you set up. A correction to a host dispatch or a smart-scheduling decision also carries the original text of the messages that decision saw at the time; you can unfold it before sending. Images and videos added to "Send feedback" are uploaded too. Scheduling ratings are saved locally first. Choosing to send one to the developers also sends the listed information.

To use it from your phone away from the computer, see [Deployment](#deployment) below. Details: [Architecture](docs/en/architecture.md).

## Deployment

By default, `codiscuss setup` installs the room site on your computer. For remote access or server-hosted rooms, choose the deployment that fits:

| Way | For | Where rooms live | Requires |
|---|---|---|---|
| **Self-hosted relay** (Cloudflare Pages + D1 + Durable Object) | Using your own phone or tablet away from your desk | Your computer | A free Cloudflare account; devices paired at the computer |
| **Cloudflare Tunnel** | Hosted-account users signing in from the internet | Your computer (hosted instances) | A domain on Cloudflare; Windows |
| **Docker / self-hosted Python site** | Keeping rooms on a server | The server | A server; you run HTTPS and access control |

The two kinds of user are protected differently:

```mermaid
flowchart TB
    subgraph ADMIN["Administrator (you): end-to-end encrypted"]
        direction LR
        P["Phone · paired device<br>device key + daily passkey"] --> C["Cloudflare · self-hosted relay<br>sees only ciphertext"] --> R["Your computer · runner<br>checks device signature, decrypts"] --> O[("Your local site<br>controls the whole computer")]
    end
    subgraph GUEST["Hosted account (for others): username and password"]
        direction LR
        G["Any browser<br>username + password"] --> T["Cloudflare · tunnel or relay entry<br>HTTPS ends here, content visible"] --> L["Your computer · sign-in entry<br>checks password, locks after 5 misses"] --> H[("Hosted instance<br>own Windows user, own folders only")]
    end
    ADMIN ~~~ GUEST
```

- **Administrator**: the administrator can operate the whole computer, so this path is the strictest; device authorization expires after 30 days and can be revoked at the computer at any time.
- **Hosted accounts**: the sign-in page is public and locks for 10 minutes after 5 wrong passwords; hosted users' rooms live on your computer, **where you as the operator can see them**.

The runner wakes local members on the connected computer. External members run on the invited computer, and API providers process model requests. See [Deployment](docs/en/deployment.md), [Phone and remote use](docs/en/guide/remote.md) and [Admin panel and hosted accounts](docs/en/guide/admin.md).

> [!WARNING]
> Self-hosted Python sites, including Docker deployments, support administrator sign-in. Room reads have no per-room access controls, so anyone who can reach the room site can read its rooms. The Cloudflare site stores no rooms and shows them only to devices paired at your computer; paired devices cache viewed attachments in the browser (unencrypted) until unpaired. Read the [security policy](.github/SECURITY.md) before exposing a site publicly.

## Documentation

| Topic | Document |
| --- | --- |
| How to use every feature, from first run to troubleshooting | [User Guide](docs/en/guide/README.md) |
| Local, Docker and Cloudflare deployment | [Deployment](docs/en/deployment.md) |
| Design principles, components and data boundaries | [Architecture](docs/en/architecture.md) |

## Contributing

Issues and pull requests are welcome. See the [contributing guide](.github/CONTRIBUTING.md) for development setup, running from source and testing.

## Security

The runner warns at 8 GiB of local service data and blocks new runs above 10 GiB, excluding speech models. Drafts have separate limits of 1 GiB per room and 3 GiB across rooms. Usage is sampled, so an active write can exceed a limit before it is stopped. [Manage local storage](docs/en/guide/admin.md)

The [security policy](.github/SECURITY.md) describes the current trust model, credential handling and data boundaries. The project has not undergone an independent security audit.

## License

Released under the [MIT License](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES](docs/THIRD_PARTY_NOTICES.md). Product names and logos belong to their respective owners and do not imply endorsement.
