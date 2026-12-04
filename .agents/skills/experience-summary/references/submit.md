# 提交房间总结

用 `room dispatches --view messages|chains` 核对派活和 `intervention_reasons`，用 `message view` 核对用户原话。准备 UTF-8 JSON：

- `summary_message_id` 是发起总结的房主消息编号，不自动算作依据。
- `suggestions` 最多五项。每项带 `message_id`（主要依据）和 `text`（最多 300 字），其他依据用 `extra_sources: [{message_id}]`，限本房间。同一条消息不重复计数；只有一处依据时，必须引用用户本人原话。
- 调度经验用 `kind: "rule"`。修改带原经验 `id`，删除另带 `remove: true`。短期带 `expires_at`，用含时区的 ISO 8601 时间；改成长期传 `null`。
- 工作流用 `kind: "workflow"`、`workflow`（工作流编号，新增时用拟定编号）、`workflow_action: "add"|"edit"|"remove"`，`text` 写具体改动和理由。确认后再在工作流页处理。
- 房间策略用 `kind: "room_strategy"`，`room_id` 填本房间，`text` 是拟追加的文字。

提交用 `codiscuss launch experience-propose --file JSON`，API 主持人用 `propose_experience` 提交同样字段。用返回的 `url` 作确认链接。没有建议也交 `suggestions: []`，让每日复盘知道这个房间已看过。
