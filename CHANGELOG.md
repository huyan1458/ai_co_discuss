# Changelog

This changelog records major changes by npm package version. Entries before 0.5.0 cover selected milestones. The Chinese edition is available in `CHANGELOG.zh-CN.md`. The version number at the top left of the website links to the changelog.

## 0.6.18 (2026-12-05 04:19)

- Changed: This release only contains behind-the-scenes stability fixes; nothing changes in rooms.

## 0.6.17 (2026-12-05 03:53)

- Fixed: In the English interface, the @ menu now shows "Everyone" and "Everyone in turn" and inserts @all and @all-seq instead of Chinese names.

## 0.6.16 (2026-12-05 00:58)

- Changed: After you submit a question card, your answer appears in the chat right away, showing the question and all options with your choice highlighted.
- Changed: Merged rules appear under "Recent" at the bottom of the overview, with a line-by-line comparison and "Undo" for the whole batch.

## 0.6.15 (2026-12-04 22:59)

- Fixed: On phones, the keyboard no longer covers the editor or comment box when editing project files.
- Fixed: Long scheduled report descriptions no longer overflow their card; they show two lines with the full text on hover.

## 0.6.14 (2026-12-04 09:11)

- Fixed: Large blank gaps between pending items on the Experience page on iPhone, and the project files header taking an extra row on phones.

## 0.6.13 (2026-12-04 04:32)

- Changed: When merging rules hits a conflict, click "Talk to MOSS" to settle which wording to keep and let MOSS resubmit, or "Put back".

## 0.6.12 (2026-12-04 03:22)

- Changed: Rule suggestions are now picked with "Accept" under "Waiting for you" and merged by MOSS together on "Submit", with batch undo.
- Changed: Rules you edit directly take effect immediately without waiting for a MOSS check.
- Changed: Daily review only wakes MOSS when there has been enough new activity, skipping quiet days.
- Changed: "Preview" on the host and member pages opens a side panel; pick a role, then a model or platform, to see what it actually reads.

## 0.6.11 (2026-12-04 02:05)

- Changed: The "Experience" page now uses side navigation, with an "Overview" of daily review status, items "Waiting for you" and recent records.
- New: Short-term rules show days left; use "End date" to change it or "Make long-term".
- New: After opening a source message from the Experience page, return to where you were in one click.
- New: An archived room you are viewing can be restored with "Restore" or removed with "Destroy room" directly.

## 0.6.10 (2026-12-04 00:40)

- New: Type "/" and pick "Summarize lessons" so the host distills up to five lessons from the room, checked by MOSS and confirmed on the "Experience" page.
- New: Choose a "Host strategy" for a new room: "Balanced", "Fast", "Thorough" or "Save tokens".
- New: Click "Join a group" under the MOSS window list to add MOSS to a QQ group and fill in "Group notes".
- New: Room search matches Chinese titles by pinyin and pinyin initials.
- Changed: System prompts moved to the "Experience" page; host rules per model are toggled and edited under "Built-in".

## 0.6.9 (2026-12-03 22:23)

- New: Click "Review now" to run a "Daily review" right away; if the last one failed or is still pending, the card shows when and why in orange.
- Changed: Conflict choices use shorter buttons such as "Replace" and "Keep both", and review reports expand in place.
- Changed: The "Scheduling" tab now appears only in MOSS windows, not in regular rooms.

## 0.6.8 (2026-12-03 21:05)

- New: Expand "Room performance" under "Details" in the analytics report to see each room's model usage and delivery times, and jump into a room.
- New: A "Scheduling" tab at the top of a room lists every scheduling decision, its choice and confidence, linking back to the message.
- Changed: Pick a "Category" when editing a workflow; workflow pickers group by category.

## 0.6.7 (2026-12-03 13:38)

- New: MOSS can work in linked QQ groups, merging group messages live, escalating to private chat, and looking up group history and files.
- New: CodeBuddy Code, Grok Build CLI (preview) and DeepSeek Harness can join rooms as members.
- New: Owners can "Make observer" to seat a read-only member for advice that also checks returned file changes in the background.
- New: Start a room with a workflow picked by category from the new-room panel, "New room with this workflow", or "Or start with a workflow" in an empty room.

## 0.6.6 (2026-12-03 09:06)

- Changed: The "Experience" page is redesigned, with a MOSS daily review card on top to "Chat with MOSS", toggle "Daily review" and pick the time on a wheel.
- Fixed: If the computer sleeps, shuts down or the service stops at review time, the most recent daily review now runs on recovery instead of being skipped.
- New: On phones and tablets, long-press a room or tap "⋯" to "Copy room reference" and paste it into the composer.

## 0.6.5 (2026-12-03 07:51)

- Fixed: On touch screens, the mode switcher beside the composer no longer shifts out of place when expanded, and its buttons are more compact.

## 0.6.4 (2026-12-03 04:16)

- New: Choose a "Speed" tier for MOSS, when joining as an external member, and on workflow agent cards, including Fast where supported.
- New: Right-click a MOSS software row to change "Model", "Reasoning effort", "Speed" and "Project access".
- Changed: In full-screen image view, switch to other images in the room with side buttons, arrow keys or a swipe on mobile.

## 0.6.3 (2026-12-03 02:08)

- New: Switch the find bar to "All rooms", or press Ctrl+Shift+F to search across every room.
- Changed: Image, video and model modes open without setting up a service first; "Settings" in each panel's title leads to its setup.
- Changed: In media modes, the button next to the paperclip shows the current method and opens its options; add reference images and models with the paperclip.

## 0.6.2 (2026-12-03 01:09)

- New: Expand "Wake-up text" at the start of each private-chat turn to view and copy exactly what the member received.
- Changed: Experience to remember is checked by MOSS first; review before and after under "Waiting for you", and choose how to keep it on a "Conflict".
- Changed: Active experience entries show their "Source", and you can withdraw any single source.
- Changed: Images you send go straight to members that can view images, with no separate download.

## 0.6.1 (2026-12-02 23:58)

- New: The host's "Experience" page manages experience rules; turn on "Daily review" and MOSS reviews each day, suggesting rules and workflow drafts you can apply.
- New: "Video generation" can be "AI-coded", making videos with code without a video service; "Generate model" lets you pick a modeling expert.
- New: "Export data" from the analytics report as CSV tables or JSON.
- New: Set "Conversation width" to "Narrow", "Default" or "Wide" for messages and private chats.
- Changed: Click "Refresh usage limits" anytime; scrolling up in a private chat no longer snaps back to new output.

## 0.6.0 (2026-12-02 06:56)

- New: External members can edit files in their own mirror and submit proposed changes; the owner reviews the diff before applying, and can undo later.
- New: Pick "Generate model" in the composer to create 3D models, and rotate or zoom model files right in the room.
- New: Private chats let you "Allow" or "Deny" a member's tool requests, "Compact context", and send attachments.
- New: "Copy" a member to add one with the same setup; the member menu quickly switches project access, model and effort.
- Changed: Queued untargeted messages reach the host when members hand work back; "Continue without waiting" stops slow runs from blocking the room.

## 0.5.67 (2026-12-01 20:11)

- New: "Media options" for composer image generation adds "Image count" to generate multiple images at once up to the service limit, with smoother mode-switcher transitions and image-loading visuals.
- Changed: Tightened the per-call timeout for smart scheduling to prevent slow responses from stalling dispatch; expanded local analytics cache capacity and preserved current results when storage fills up, showing prior cache first across day rollovers.
- Fixed: Long queue waits during member setup could falsely report lost connections or inaccurate status indicators; also fixed file rollback potentially using the wrong version after uncheckpointed runs and Antigravity (Gemini) failing to continue after editing and rewinding.
- Fixed: Missing right indentation on inserted replies, overly tall line spacing in file diffs, missing member names in the rename panel, layout flicker when clicking "Edit" on a message, and the speed-switch notice omitting "Ultrafast".

## 0.5.66 (2026-12-01 11:06)

- Fixed: Very large Codex logs or scanning large project workspaces could stall the local service, dropping remote connections or losing usage readings and previews.
- Changed: Generating images or video from the composer now clears the draft immediately and shows a generation card with option tags, smoothly revealing finished images from blur to crisp with "Retry generation" on failure.
- Changed: Remote attachment uploads, downloads, and original-image previews now estimate speedup from observed transfer rates before switching to cloud drive; setups without cloud space are unaffected.

## 0.5.65 (2026-12-01 08:41)

- Changed: The composer's "Text / Image generation / Video generation" switcher now stays tucked on the side (expanding on hover on desktop, or via a side handle on phones), freeing bottom-bar space.
- Changed: On phones, file preview supports swiping right from the left edge to close and dragging freely to the bottom-right corner with "Release to minimize" (preserving open files and scroll position); image preview backdrop blur is softer.
- Changed: The new-room template picker moves into the header bar, combining switching, setting default, updating, and "Save as new template…" in one popover to free form height.
- Changed: On phones, quota rings move left of voice playback and the quota popover centers at full width; exhausted `0%` bars now use an empty track with red text for clear contrast.
- Fixed: Reduced layout flicker after sending messages, restored pulse and wave activity animations alongside unified loading visuals, and fixed shaking webpage preview loaders and extra transcript whitespace.

## 0.5.64 (2026-12-01 04:26)

- New: The message box switches between "Text", "Image generation", and "Video generation" with "Media options" (supporting reference images, masks, and task resume); image generation supports both "API image generation" and "Codex subscription image generation".
- New: Editing and rewinding an older message adds "Also restore files changed by the rewound runs" to revert checkpointed project files untouched by later edits, reporting restored and skipped files.
- New: Viewing file diffs on an execution card lets you click or drag line numbers to add comments to the message box, optionally mention that member, and restore comments when withdrawing a message.
- New: Opening images from the Files tab, answer cards, ZIP archives, or cloud space lets you smoothly browse sibling images in place; also fixes desktop message images with thumbnails opening too small.
- New: Attachments add "Download via cloud drive"; slow loading of unthumbnailed originals (such as GIFs) on other devices now auto-switches to cloud acceleration with progress, and the viewer reuses the same transfer.
- Changed: Account quotas now show remaining capacity with a draggable "Display line" to choose accounts shown under the message box; members using Fast or Ultrafast show a speed badge, and "Share image" under all-time analytics downloads a full summary card.
- Changed: Local file links in messages now open in the in-app preview; model pickers sort naturally by name with live search; "Display time zone" trims to 39 common cities (including Beijing/Shanghai), and "Local room preferences" moves to its own collapsed section.
- Fixed: Faster directory and page loading with unified loading animations; fixes text jitter while scrolling, overlapping detail popovers, inaccurate hints when @-mentioning the host, and missing status lights for exhausted rounds or failed handovers.

## 0.5.63 (2026-11-30 21:40)

- New: "Settings → Appearance" adds "Display time zone" with search by city, zone, or offset, immediately updating message dates, quota resets, and analytics periods.
- New: Multi-file HTML pages can now be previewed or opened in a new tab from other devices on demand without publishing first (files are not uploaded to the cloud).
- Changed: "Host's default access" and the linked-room message limit move to "Local room preferences" under "Advanced settings" when creating a room, applying immediately without being overwritten by templates.
- Changed: The file preview toolbar consistently shows "Keep in cloud drive" and "Download", while "Open locally" and "Show in folder" on the local web page move into the top-right "…" menu.

## 0.5.62 (2026-11-30 19:50)

- New: MOSS task and child rooms add "Convert to regular room" in the room menu to clear task badges, unbind the task, and continue using them normally.
- New: On the local web page, message attachments and the image viewer add "Open locally" and "Show in folder", and file views and attachment tooltips show the real local path.
- New: Clicking the duration on a member answer card expands "Time by phase" and "Run steps" to show time to first activity and stage breakdown.
- New: Analytics overview and share cards now show de-duplicated active time alongside total work time, with faster room and analytics loading.
- Changed: New rooms always keep at least one default template; one-off form edits apply only to that room without overwriting the default template.

## 0.5.61 (2026-11-30 16:43)

- New: Rooms add "Host strategy" ("Balanced", "Fast", "Thorough", "Save tokens"), plus custom text and "Save as personal strategy" for reuse across rooms and room templates.
- New: "Deploy as website" adds "Require an access password" (marked "Password required") and "Deploy a new version" to update live sites; multi-file pages show source online with a deploy option.
- New: MOSS group windows add an input box to send "Owner instruction" messages from the web (with attachments and queuing); replies stay in the window unless you ask MOSS to post to the group.
- Changed: When cloud space is set up, slow attachment opens, downloads, and uploads on other devices automatically switch to cloud drive after 5 seconds, with "Open via cloud drive" on failure.
- Changed: Setup adds optional bundled skills (such as `forum-browsing`); MOSS group windows now use standard read-only mode, supporting Claude Code, Codex, Antigravity, and model APIs.

## 0.5.60 (2026-11-30 06:04)

- Changed: The Analytics header uses a more compact layout and reports load faster.
- Changed: On phones, the four sidebar shortcuts arrange into a 2×2 tile grid, leaving more space for the room list below.
- Fixed: Older staged web page cards could not be previewed or opened in a new tab; pages outside project folders now explain why and can still be deployed with the rocket button.
- Fixed: Using "Mark as read" on a waiting or unread room could leave the sidebar waiting count and state out of sync.

## 0.5.59 (2026-11-30 04:40)

- New: When viewing a local attachment on another device is slow or fails, the image viewer, file preview, and media fallback add "Load via cloud drive" to transfer it through a temporary cloud copy.
- Changed: With "Full host control" enabled, a host cannot raise a member's project access above its own (capped at "Can write" if unmanaged); switching hosts no longer guesses access from a host managed by its own session or app.
- Fixed: On phones, tapping the empty space after an attachment placeholder in the message box could jump the cursor back to the start.

## 0.5.58 (2026-11-30 03:28)

- New: Save a room's members and collaboration settings with "Save as template" to apply in one click; a default template also applies to quick-create and MOSS rooms.
- New: Analytics splits into "Live" and "Reports" tabs, adding "Last 24h", "Custom" date ranges, and "Did smart scheduling help?" with jump links to sample messages.
- New: Project folders on the local web page stream large files and support "Upload folder" (or drag-and-drop), plus "Open locally" and "Show in folder" for files and answer cards.
- New: Project folders and cloud space add "Properties" for total size and item counts, and multi-select adds "Properties" and bulk "Keep in cloud drive".
- New: Software with speed tiers (such as Codex) adds a "Speed" setting; model APIs add "Full access", while read-only and writable tiers now block unrelated commands.
- Changed: Rooms created by MOSS go into a dedicated "MOSS Delegations" folder; "Clear conversation" now confirms in two steps with a memory reminder, and owner group delegations can use "Full access".
- Changed: Account quotas show each account's subscription plan (with manual selection when unavailable), role presets can be dragged to reorder, and child rooms under "Recent activity" show 5 first.
- Changed: Switching views and dialogs shows cached data immediately while refreshing in the background; channel reminders for waiting rooms wait 10 unread minutes, and any new message clears the wait.

## 0.5.57 (2026-11-29 09:53)

- New: You can give MOSS scheduled duties, such as "report yesterday's status every day at 9:00". The Main window runs them on time and shows the result as a "Scheduled report" card, also sent to you when a message channel is bound.
- New: In the Main window or "Direct messages", ask MOSS to check what a group is talking about, and it passes the request to that group's MOSS. By default it only does the work without speaking in the group, and reports back to the window that asked.
- Changed: MOSS's private chat window is renamed "Direct messages". Its answers are no longer sent back to the channel automatically; MOSS decides what to send, and hands platform tasks such as installing or deploying to the Main window.
- Changed: Changing MOSS's software, model, and effort now uses the "Software and model" dialog, where you can "Switch" and keep the current conversation or start a "New conversation".
- Changed: The host's "Scheduled check" now wakes it at its interval even when the room is idle, using one round of the original task chain each time, and turns off when the rounds run out.

## 0.5.56 (2026-11-29 07:12)

- New: MOSS's Main, Private chat, and group windows all have a "Private chat" tab like any room, for talking to MOSS on its own; private chat in a group window stays on the website and is never sent to the group.
- Changed: MOSS can only be added to a group from the website; @-mentioning MOSS with "开始工作" (start work) in the group no longer turns it on. The room owner can still send "停止工作" (stop work) in the group to stop it.
- Changed: Enabling a project workflow no longer asks you to trust it first; cards import with the project access the workflow specifies, which you can change at any time. Members added from a preset always start read-only.

## 0.5.55 (2026-11-29 04:08)

- Fixed: MOSS private chat could not be set up on first use. Clicking "Private chat" on the website now asks you to choose software, then "Start conversation"; if a channel message arrives first, the link in MOSS's reply opens the same page.
- Changed: MOSS hands work to an existing room only when it continues that room's current or just-finished work, or when you name the room; other new tasks get a new project room.

## 0.5.54 (2026-11-29 03:19)

- New: The "Workflows" page switches between "Card view" and "List view", and your browser remembers the choice.
- Changed: To select multiple project or cloud-space files, choose "Select" under "More actions"; in project folders you can also long-press (right-click on a computer) an item.
- Changed: "New folder" moves next to the "Rooms" heading in the left sidebar; on phones it is at the top of the "…" menu there.
- Changed: Account quotas are read after a member finishes a round instead of being polled in the background; readings older than 1 hour show how many minutes ago they were read.

## 0.5.53 (2026-11-29 01:06)

- Changed: Giving a thumbs-down to a host's assignment now takes a free-form comment instead of choosing "Who should it have gone to"; the rating buttons are just 👍👎 icons.
- Changed: When a page button asks MOSS to install voice, set up notifications, or deploy, the request is written as one sentence in your own voice, making the room history easier to read.
- Changed: Pressing `Esc` to clear the room find box also closes it.

## 0.5.52 (2026-11-28 23:54)

- New: "Settings → Appearance" adds "Archive button in room list": "Menu only" by default, or "Show on hover" to show the archive button when you hover over a room.
- Changed: Reopening the "Analytics" page first shows this device's previous results with the time they were computed, then updates automatically when the recalculation finishes.
- Changed: On phones, find in a room through the filter button at the top right, then "Search messages".
- Changed: The duration on member cards moves to the end of the process line at the bottom of the card.

## 0.5.51 (2026-11-28 22:30)

- Changed: A member's context use is now a thin progress bar: gray normally, amber at 80%, red at 95%.
- Changed: On a computer, the MOSS window list can collapse into a column of avatars; to add MOSS to a group, click "Join a group" at the bottom of the list.
- Changed: "Collaboration settings" in the MOSS "Room" tab are now rows you turn on with "Enable", taking effect immediately; click "Settings" on a row for details.
- Changed: The "…" menu for cloud-space files no longer offers "Bring into project".

## 0.5.50 (2026-11-28 20:16)

- New: "Send feedback" at the bottom of "Changelog" sends your report straight to the developers, with the version, system, and configured software names attached.
- New: Members read cloud-space attachments from a local attachment cache, so the same attachment is no longer downloaded once per member, and read-only members can read it too.
- Changed: The cloud space is split into "Temporary files" and cloud drive files: large attachments sent with messages are kept for 7 days by default, and anything you want to keep can go to "Keep in cloud drive".
- Changed: A member's context use is now shown as a small battery bar, distinct from the quota ring; green with room to spare, amber at 80%, red when full.
- Changed: Software, folder, memory, and other settings for each MOSS window are gathered in that window's "Room" tab.

## 0.5.49 (2026-11-28 15:13)

- New: Each MOSS window can "Clear conversation", moving the old history to "Past conversations"; settings add "Memory", where you can view and edit what MOSS keeps long term. Clearing the conversation or changing software keeps it.
- New: When a parent room hands work to a child room, the result updates the parent room's send card and notifies its host; if no result arrives, a reminder is sent once.
- Changed: "Quick create" now adds the AI ranked first in the "Official" row as host; reorder that row with "Manage".
- Changed: While the host is busy, `/discuss` and `/goal` commands wait in the queue and are sent once the host is free.

## 0.5.48 (2026-11-28 09:58)

- New: The cloud space supports S3-compatible object storage (such as self-hosted Garage), so large files uploaded from the web page can go straight to your own bucket.
- New: Workflows open in a flow canvas, and new or imported workflows can be saved globally or to this project.
- Changed: New folder, rename and delete confirmations now use one dialog; the cloud space "Recycle bin" is a labeled button.
- Changed: Deleted project files no longer go to a recycle area; you confirm first, and deletion is permanent.
- Fixed: Clicking "Download" on an image or PDF in the cloud space navigated away from the page; it now downloads.

## 0.5.47 (2026-11-28 06:35)

- New: "Find in room" at the top of a room (`Ctrl+F`) searches messages, execution progress, and attachment names; "Search" in the left sidebar searches every room and MOSS on this computer at once.
- New: MOSS can join QQ groups: click "+" in the window list on the website, or have the room owner @ MOSS in the group with "开始工作" (start work). Each group gets its own window and settings.
- Changed: MOSS is split into "Main", "Private chat", and one window per group, each with its own history, session, and settings; channel private chat is read-only by default.
- Changed: When a member is waiting for your reply, the room name in the left sidebar brightens with a yellow dot, and "Rooms" shows how many rooms are waiting. Read status syncs across devices.
- Changed: While a member is busy, a single queue line under the message lists who it is waiting for; when the host asks for more rounds, the right panel shows the reason and you can click "Approve N rounds".

## 0.5.46 (2026-11-28 02:04)

- New: The "Analytics" page adds "Subscription use": how much of each subscription you used over the past 8 weeks, how often you hit limits, and whether to upgrade or downgrade.
- New: The room list can switch between "Manual order" and "Recent activity".
- New: Select several items in project folders and the cloud space to download, move or delete them together.
- Changed: The cloud space now lives in the "Files" tab and works like a project folder; the line under the message box shows each account's tightest quota.
- Changed: Typing `/` to pick a workflow lists the project's workflows first, then the global ones.

## 0.5.45 (2026-11-27 23:00)

- Changed: "Workflows" is now its own page at the top of the sidebar, listing workflows as cards with "New" and "Import" at the top right.
- Changed: Messages for a busy member no longer take a card in the conversation; they wait in the queue above the message box, showing who sent them to whom, and each can be cancelled.

## 0.5.44 (2026-11-27 21:46)

- New: "Cloud space": a drive for each account where you can create folders, upload, preview and download several files at once; deleted items go to the "Recycle bin" and can be restored within 30 days.
- New: Share a cloud space file with a link valid for 1–30 days, optionally with "Require an access code".
- New: Large files use the cloud space: attachments up to 2 GiB, big project files can be downloaded away from the computer, files can be "Save to cloud space" and cloud files "Bring into project".
- New: Uploads, download preparation and other file jobs show their progress under "Transfers", where you can cancel or retry them.
- New: When a member stops to wait for your reply, its room is marked "Waiting for you" in the sidebar, and a long wait sends a reminder through your notification channel.
- Changed: "Platform steward" is renamed "MOSS", moves to the top of the sidebar and can answer how-to questions and tell you which rooms need you.
- Changed: Members' context usage and account quota now sit together under "Members and settings", with a clear warning above 80%.
- Changed: When the computer goes offline the page warns once and tells you when it reconnects; unsent messages for the same room share one reminder.

## 0.5.43 (2026-11-27 08:14)

- New: "Platform steward": a dedicated chat where a local AI handles platform chores such as installing local voice, setting up notifications, making share cards and analyzing dispatch.
- New: "Invite an external user" lets someone join the room's chat from a link, with no install or sign-in, and you can disconnect them anytime.
- New: Member cards show context usage, tokens used per turn and account quota (5-hour / 7-day windows or balance).
- New: Besides WeChat, notifications can go through Telegram, Discord, QQ and Feishu bots.
- New: The "Analytics" page adds a "Live" view and "How well the host dispatches" to compare how the host assigns work.

## 0.5.42 (2026-11-26 22:30)

- New: On phones, swipe right on a file preview and let go in the corner circle at the bottom right to fold the window into a floating button, keeping the file open.
- Changed: Renewing a published website now offers 1, 3 or 7 days.
- Fixed: On phones, a file's long-press menu would not close when tapping elsewhere.

## 0.5.41 (2026-11-26 20:52)

- Changed: The "Analytics" page is redesigned: it opens with workload and a timeline, and "Needs a look" lists issues to handle, each linking to the message that assigned the work.
- Changed: The share image now shows the AI team's workload: total hours worked, the most experts running at once and a running curve.
- Changed: WeChat settings moved to Settings → "Notifications"; a Goal waiting for your confirmation sends a WeChat reminder after 3 minutes.
- Changed: When smart scheduling finds a message needs no reply, it now hands it to the host.

## 0.5.40 (2026-11-26 18:54)

- New: "Manage attachments" on the "Room" tab lets you clear attachment originals to free up space.
- New: The "Files" tab has back and forward buttons, including mouse side buttons on computers; on phones, swipe sideways to go back, forward or return to the folder.

## 0.5.39 (2026-11-26 17:27)

- Changed: Phones and other devices in Asia reaching the computer through the online site now relay through a nearby data center, so responses come faster.
- Fixed: On phones, long-pressing a file to open its menu also opened the file on release, and the menu could no longer be closed.

## 0.5.38 (2026-11-26 10:05)

- New: The "Files" tab can switch to "Icon view", showing image thumbnails (on Windows computers for now).
- New: Images a Markdown file links from the project now show in its preview; click one to page through them in the viewer.
- Changed: In the image viewer, an image that fits the view stays centered; dragging only pans once zoomed in.

## 0.5.37 (2026-11-26 09:01)

- Changed: Phones and other devices previewing project images on the computer show a "Reduced preview" first so they load faster; tap "View original" for detail.
- New: "Paired devices" shows "Recent relay timings (ms)", so you can see which leg is slow.

## 0.5.36 (2026-11-26 04:22)

- New: On phones, swipe left or right to switch images in the viewer; the side buttons hide when left idle.
- Changed: Images and files viewed from a phone or tablet through the computer are cached in that device's browser, so they open faster next time.

## 0.5.35 (2026-11-26 03:23)

- New: On the "Analytics" page, open a folder to see each room's share, plus new sections for runs by model and for workflows.
- New: Dragging a room or member into the message box inserts a highlighted reference that one backspace removes whole.

## 0.5.34 (2026-11-26 02:14)

- New: The "Analytics" page shows weekly and monthly reports, how each member did and where work got stuck, and exports a share image.
- New: Switch a member's project access right from "Project files" in its member menu.
- Changed: A member's background tasks fold into one line; open it to see each task's progress.
- Changed: "File changes" under an answer shows how many files and lines changed, and opens by itself when only a few files changed.

## 0.5.33 (2026-11-25 23:39)

- Changed: A request from another room is complete once its answer is sent, and the card sent back keeps the full text.
- Changed: When a member's background work ends, its card sums up how many tasks ended and how many failed.

## 0.5.32 (2026-11-25 22:37)

- Changed: When another room asks this room's host for something, the answer goes back to that room automatically and wakes its host.
- Changed: The room menu is shorter; exporting, copying links and the like now sit under "Share".

## 0.5.31 (2026-11-25 21:17)

- Fixed: Model API members resuming an old session could not use room commands; they now start a new session and the card says why.
- Fixed: After a prompt changed, model API members kept working from the old prompt.
- Fixed: Previewing a site without confirming the deploy still left a site card under the answer.

## 0.5.30 (2026-11-25 19:42)

- Fixed: Previewing some web page files showed only the top and left the rest blank.
- Changed: Very large web page files open faster in the preview and no longer flash their source first.
- Fixed: Triple-clicking a whole list item to annotate it lost the underline and number.

## 0.5.29 (2026-11-25 18:37)

- New: When viewing an image, the side buttons or left and right arrow keys step through the other images in the message.
- Changed: Large images in messages show a thumbnail first so they load faster, then switch to the original.
- New: Web pages in a project can open in a new tab, with their images and scripts working.

## 0.5.28 (2026-11-25 07:24)

- Changed: Hosts can message other rooms' hosts directly without linking first; "Parent and child rooms" on the right shows related rooms.
- Changed: With host permissions on, the host can adjust members' project access as needed, including "Full access".
- New: "System prompt" shows each software's built-in reminders, such as asking members to note progress midway.

## 0.5.27 (2026-11-25 05:21)

- New: Link existing rooms so their hosts can pass messages; rooms the host creates sit under their parent room.
- New: Subtasks, timers and other background work a member starts are listed under its run card, and their results arrive as a "Follow-up".
- New: "Pin room" keeps a room from being archived, destroyed or auto-destroyed.
- New: Write a "System prompt" in Settings for all members or for one platform's members.
- Changed: Click any #number to jump to that message, then "Back to where you were".

## 0.5.26 (2026-11-24 20:25)

- Fixed: When the website or the local service stalled briefly, members' work in progress was wrongly marked as failed.
- Changed: Several program notices to the host in a row now share one card instead of flooding the room.
- Changed: In rooms where the host changed partway, each message shows the host at that time.

## 0.5.25 (2026-11-24 10:58)

- Changed: When the host is woken automatically after a failed run, the failed card stays visible with the new run right below it.
- Changed: Simplified the workflow editor header on narrow screens and mobile file preview layout, standardizing phones on portrait.

## 0.5.24 (2026-11-24 09:41)

- New: Bundled workflows add task-dispatch and update flowcharts across the other built-in workflows.
- Changed: Uploaded attachments left unsent for over 24 hours are cleaned up automatically; sent and queued attachments are kept.
- Fixed: On phones, tapping the attach button with the keyboard open misplaced the picker, and archiving a room now keeps the sidebar open.
- Fixed: Editing and saving a workflow canvas from a paired phone or tablet preserves companion templates and scripts on the computer.

## 0.5.23 (2026-11-24 08:11)

- Fixed: Member drafts could fill the C: drive. Dispatching now pauses when local data (excluding speech models) exceeds 10 GiB, drafts exceed 3 GiB, or the system drive runs low.
- New: The "Storage" tab in the management panel shows usage and clears temporary files; if a room is blocked, clean up with `$codiscuss-draft-cleanup` outside the room, then click "Retry".
- New: Speech models and hosted accounts' project data can live on another drive.
- New: Save members as project presets, and click a member in "Speaking order" to jump to their latest message.


## 0.5.22 (2026-11-24 00:12)

- New: Child rooms created by the host group under their parent room, collapse and expand, and auto-expand on activity.
- New: Drag to reorder saved projects in the project manager, and double-click a room name in the desktop sidebar to rename it.
- Changed: Changelog timestamps now show the exact minute, with key milestone releases before 0.5.0 added.
- Changed: Switching back to a recent room keeps members' model and effort visible right away, and loading videos match the current theme.

## 0.5.21 (2026-11-23 22:55)

- New: Bundled workflows add tri-model-dev and update flowcharts across the other built-in workflows.
- New: Workflows support optional "Author" and "Source" fields, and the description wraps cleanly and can be edited above the body.
- Fixed: Dated time labels overlapped or clipped on phones in the timeline, and replay now scrolls to follow the active run.
- Changed: Project files delivered in answers reserve their card space while verifying, stopping messages below from jumping when scrolling or switching rooms.

## 0.5.20 (2026-11-23 20:48)

- New: Customize share cards by editing text, picking a room image, or using "Upload cover" with cropping; updates keep your cover.
- New: Antigravity automatically retries up to 3 times in the same session after mid-run network drops, with a "Retry now" option.
- New: Run details add "Run diagnostics" for progress, retries and file attribution, and API members now have time limits so runs do not hang.
- Changed: Timeline replay now auto-zooms to follow the playback line when "Follow" is on, with a unified zoom and replay bar.
- Changed: Interjected messages now nest under the original message; revoking or renewing a shared link updates the list immediately.

## 0.5.19 (2026-11-23 16:46)

- Fixed: Background share uploads failed immediately on brief network drops instead of retrying automatically.
- Fixed: After a share failed, its card under "Shared" still showed upload progress and pushed buttons off screen.
- Changed: Unticking attachments while sharing updates the selected count and size live, with a single scroll list and no extra sort buttons.

## 0.5.18 (2026-11-23 10:00)

- New: Sharing prepares and uploads in the background even if you lock or leave the page, and "Filter files" supports preview and sorting.
- New: The workflow canvas adds "User" and "Branch" nodes to mark where you step in and where flows split.
- Changed: Reorder speaking order by dragging in the "Room" tab, edit multiple members in a row, and find paused members grouped below.
- Changed: Previewing a ZIP archive now lists its contents first and loads a file only when you click it, so large archives open faster.
- Changed: Sent images keep their local preview and scroll position, and denied operations on finished answers are folded by default.

## 0.5.17 (2026-11-23 07:41)

- New: Pick attachments by type or with "Choose files" when sharing; share links now carry up to 300 MB (100 MB per file).
- Fixed: On phones, the replay toolbar buttons and time marks crowded into each other.
- Changed: When a phone or tablet asks for a folder the computer has not opened to it, it now says why and how to allow it on the computer.
- Changed: A small arrow after the version number at the top left shows it opens the changelog.

## 0.5.16 (2026-11-23 04:20)

- Fixed: "Deploy as website" always failed when a member published, and was refused on computers with sign-in protection.
- Fixed: Work you leave for after a discussion is now picked up by the host once the discussion ends.
- Changed: Website cards under answers look like a small browser window, showing the address, version and expiry at a glance.

## 0.5.15 (2026-11-23 02:40)

- New: Pages members make can go to a public address with "Deploy as website", live for 7 days and renewable.
- New: "Busy & idle" view on the Runs page replays the whole session at its real length, with pinch zoom on phones and tablets.
- New: Members can put small interactive pages right inside their answers.
- New: Click the version number at the top left to read the "Changelog".
- Changed: Rooms with many messages open faster and scroll more smoothly.

## 0.5.14 (2026-11-22 23:16)

- Fixed: Scrolling and clicking the message navigation lagged badly in rooms with many messages.
- Changed: While smart scheduling decides who answers, the card just says "Smart scheduling analyzing"; if it fails, it explains why and hands over to the host.
- Changed: Project files and attachments delivered in answers now look the same, so they are easier to find.

## 0.5.13 (2026-11-22 21:30)

- Fixed: In rooms with many messages, the page froze for a second or two now and then while a member was working.
- Fixed: A destroyed room's file preview window stayed on screen.

## 0.5.12 (2026-11-22 20:26)

- Changed: Documents, spreadsheets, images, web pages and other finished work from members are sent as attachments by default, previewable right in the card.
- Changed: "Full host control" moved into "Advanced settings" when creating a room.
- Fixed: On an unstable network, Antigravity wrongly asked to sign in again and the work failed.

## 0.5.11 (2026-11-22 19:14)

- New: Share links can carry attachments (up to 100 MB), including project files members delivered.
- New: Set the project access the host gets by default in new rooms.
- New: Before destroying a room, "Export package" keeps a copy of its messages, private chats and attachments.

## 0.5.10 (2026-11-22 16:36)

- New: An imported expert that needs software or a model this computer lacks is marked as unable to run, with how to fix it.

## 0.5.9 (2026-11-22 08:50)

- New: Experts in a workflow can carry their own skills, and can be imported, exported or saved as presets on their own.
- Changed: Destroying a room needs two confirmations; a shared room's link must be revoked first.
- Fixed: With many rooms, updating got stuck at "The local service has not stopped".

## 0.5.8 (2026-11-22 06:20)

- New: Preview which files are inside a zip archive.
- New: Opening "Runs" on a shared page replays the session from the start.
- Changed: A workflow changed elsewhere is no longer overwritten; you are asked to "Reload".
- Fixed: Share links already sent kept showing the old interface.

## 0.5.7 (2026-11-22 03:26)

- Changed: Web demos members make can be viewed right in their answers on phones too.
- Changed: "Host permissions" save automatically when ticked.
- Fixed: On phones, scrolling down after opening a scheduling card pulled the page back.

## 0.5.6 (2026-11-22 01:15)

- New: "Destroy room" also removes members' AI conversations and drafts, and a room can destroy itself after 1, 7 or 30 idle days.
- New: Download a whole project folder as a zip.
- Changed: New messages queue automatically while a member is busy; no need to turn queueing on.

## 0.5.5 (2026-11-21 21:09)

- Changed: A message not yet picked up says why, such as a member out of quota and when it should be back.
- Changed: Folded long answers keep more of their opening.
- Fixed: The workflow canvas and expert settings were laid out wrongly on phones.

## 0.5.4 (2026-11-21 12:02)

- New: "Shared" on the left gathers your share links to renew or revoke them, and can make a share card image with a QR code.
- New: Web demos a member refers to in an answer show right in the text and can be used there.

## 0.5.3 (2026-11-21 08:27)

- New: "Share" downloads a room as a file or publishes a read-only link valid for 1–7 days, leaving out private chats and details of your computer.
- New: Tick only some parts of "Full host control"; the host can also split work into a new room.
- New: Member cards show the model and reasoning effort used.
- New: Keep sending while the last message is still on its way; a failed message can be "Resend".
- Changed: The "Room", "Files" and "Runs" tabs moved to the top of the room.

## 0.5.2 (2026-11-20 11:06)

- Fixed: Returning to a room after creating a new one lost the file preview, expanded cards and unsent drafts.

## 0.5.1 (2026-11-20 10:23)

- Fixed: Smart scheduling cards showed member IDs instead of names.

## 0.5.0 (2026-11-20 09:03)

- Changed: Cards of members at work match answered cards, showing the start time and time spent.
- Fixed: On iPhone and iPad, the file picker for attachments opened in the wrong place.

## 0.4.98 (2026-11-20 02:30)

- New: Manage project files right in the web app—create folders, upload, rename, copy, move and edit text files, with a 30-day "Trash".

## 0.4.82 (2026-11-18 18:28)

- New: Type `#` in the composer to mention project files or folders directly in your messages.
- New: Model API members can turn on web search to look up online information while answering.
- New: Large video attachments compress automatically with upload progress, and image and file previews support pinch zoom.

## 0.4.67 (2026-11-16 07:14)

- New: Invite external members so an AI on another computer can collaborate within the folders you share.
- New: Member answers show the list of files changed in that run with diffs so you can see every edit at a glance.

## 0.4.54 (2026-11-15 02:15)

- New: Switch the interface between Simplified Chinese and English.
- New: Members pop up a question card when blocked on your decision, with optional WeChat alerts and direct replies on timeout.
- New: Browse and resume existing local sessions via "Past sessions" when adding members.

## 0.4.19 (2026-11-11 01:25)

- New: Configure an image generation service in settings so room members can create and deliver images directly.
- New: Preview Word, Excel, PowerPoint, PDF, audio and video right in the app, and let model API members view image attachments.

## 0.4.5 (2026-11-09 20:53)

- New: Install local offline voice input and local text-to-speech without cloud voice API keys.

## 0.4.0 (2026-11-09 08:27)

- New: Visual workflow canvas with draggable nodes, links and auto-arrange.
- New: First built-in room workflows (such as story-serial, decision-council and trpg-classic) ready to install and reuse.

## 0.3.72 (2026-11-06 03:23)

- New: "Private chat" tab to talk with one member directly, pause its work, or inspect what it is doing.
- New: Highlight text in Markdown previews or answers to add excerpts and comments directly to your next message.

## 0.3.57 (2026-11-04 20:09)

- New: "Files" tab and floating preview to browse project folders, code, Markdown and images right in the room.

## 0.3.49 (2026-11-04 00:58)

- New: "Goal" mode lets the host keep driving work toward a clear goal and budget until finished.
- New: Pair phones and tablets securely by QR code to use your computer's rooms and AIs remotely.

## 0.3.42 (2026-11-03 17:45)

- New: Save and enable reusable multi-AI room workflows inside a room.
- New: Enable "Full host control" per room so the host can manage members and runs on its own.

## 0.3.27 (2026-11-02 21:38)

- New: Voice input and spoken answers, plus message queuing when members are busy.

## 0.3.0 (2026-10-29 09:25)

- New: Withdraw pending messages or edit and rewind later messages, automatically rewinding each AI's session.
- New: "Branch from here" on any AI answer to start a new room forked from that point in each member's session.
- New: "Runs" timeline showing when each member started and how long each stage took.

## 0.2.49 (2026-10-25 00:39)

- New: Unified collaborative rooms where multi-round "Discussion" can be started and ended anytime without leaving the room.
- New: Optional "Smart scheduling" model to decide which member or host should handle unmentioned messages.

## 0.2.17 (2026-10-21 22:20)

- New: Add model API members directly (Claude, Gemini, OpenAI, DeepSeek, Qwen, Grok and custom APIs).
- New: Export and import room backups, and set read-only or write project access per member.

## 0.2.0 (2026-10-20 20:02)

- New: Multi-AI collaborative rooms with a host, `@` mentions for parallel work, and multiple instances of the same AI platform.
- New: Send image and file attachments in messages with live room updates.

## 0.1.0 (2026-10-19 06:56)

- New: First installable release connecting local AI apps such as Claude Code, Codex and Antigravity to collaborate and discuss in one shared room.
