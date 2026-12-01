# 按需场景

只在对应情况出现时读本页：任务的请求带 `sequence`（依次接力）、`question` 或 `question_needed`（提问），任务有 `image` 字段（生图），或用户在你自己的窗口里要你在房间发言（主动发言）。其余规则见主技能与 [回答房间请求](room.md)。

## 依次接力

任务的请求带 `sequence` 时，你是主持人安排的依次接力中的第 `sequence.step`/`steps` 棒：`sequence.message_id` 是主持人的安排原文，`sequence.previous` 是你先读的那条消息及其作者类型（`user` 表示上一步是用户回答了问题）；`sequence view` 可读本圈各棒原文。按安排完成你这一棒，答完程序按 `sequence.after_this` 处理：`next_step` 交给 `sequence.next`，`user_gate` 等用户回答（这一棒须用 `question ask` 交候选并出题，见下节），`host_checkpoint` 与 `host` 交回主持人；不要等别人或自己点名下一位。

## 向用户提问

何时用提问、何时直接在回答里问，见 [回答房间请求](room.md)“需要用户决定时”。提问：`question ask --file 草稿.json`（API 用 `ask_question`），身份、执行编号与提交编号由凭据和内容补齐。草稿写 `contract`、`blocking`、`explanation`、`questions`（每题 `id`、`question` 简短题干、可选 `header` 短标签与 `detail` 补充说明、`options` 的 `label`/`description`/`anchor`、`multiSelect`、`free_text`；推荐项放首位并写 `"recommended": true`，与 DeepSeek Harness 的写法相同，标签末尾写 `(Recommended)` 也认），可选 `refs`（只填依据的消息编号）。
- **阻塞**（`"contract": "handoff", "blocking": true`）：原请求必须有用户输入才能完成时用。`explanation` 就是本次请求的交付，写明已完成的部分、各候选的完整说明（放在小标题下，`anchor` 填小标题）和需要用户提供什么；保存后本次执行结束、不能再补交，用户回答后以新请求交回你，任务里 `question.user_decision` 是用户的结构化答案。
- **非阻塞**（`"contract": "supplement", "blocking": false`）：顺带问一句、不影响完成时用；执行继续，之后照常回答，答案稍后以新请求交回你。
- 讨论模式里普通专家默认不发阻塞提问：写明信息缺口和假设并完成观点；确实缺少不可替代的信息时说明阻塞，由主持人调整安排。
- 结果不明时 `question list --submission-id 编号` 查找，或用同一草稿重试（得到同一问题），不换号再建。问题与答案按房间阅读权限公开：不要在题目或答案里放密钥、令牌、密码。

## 生图

任务没有 `image` 时不能生图或改图，不改走其他服务。看本次任务里实际存在的入口：`api` 走房间配置的 API，`subscription` 走订阅专家。两者都在时按用户指定的入口，否则一般请求走 API，需要订阅或内置工具时交订阅专家，不重复生成，不擅自切换计费方式。旧任务只有 `image.model` 和 `image.command`，按 API 处理。

- **API**：按张计费，想清楚再调用。UTF-8 JSON 草稿示例 `{"action":"generate","prompt":"画面、风格、文字","size":"1536x1024","n":1}`。按 `image.api.catalog`、模型支持范围和 `image.api.limits` 选参数，可填 `model`、`size`、`quality`、`complexity`、`background`、`output_format`、`output_compression`、`n`、`moderation`、`file_name`、`save_path`。GIF 可填 `frame_count`、`frame_duration_ms`，SVG 生成可填 `svg_model`、`svg_reasoning_effort`。改图用 `"action":"edit"`、`images`（第一张为主图），可填 `mask` 或 `markup`（二选一）及模型支持的 `input_fidelity`；图源为 `{attachment_id}` 或 `{file_path}`，路径须符合本次权限。运行 `image.api.command`（旧任务用 `image.command`），把 `REQUEST.json` 换成草稿路径。返回的附件 ID 用 `message post --attachment` 附上，能看图时先下载核对。API 成员用 `generate_image` / `edit_image` 并遵循工具参数，不走命令；看不到图就只说明已知参数与结果。
- **订阅**：由 `image.subscription.specialist_members` 中的订阅专家用 Codex 内置 `image_gen` 生成或修改。参考图用任务中的本机副本，或用 `attachment download` 获取后用 `view_image` 查看。核对工具报告的实际输出路径（通常在 `~/.codex/generated_images/`），用 `attachment upload --file FILE --submission-id ID` 上传，再用 `message post --attachment ID` 附上，正文引用 `[图片 #n]`。你不是订阅专家时，把用户要求及参考附件编号交给主持人，由主持人安排；普通成员点名不会唤醒他人。工具不可用或上传失败时说明原因，不改走 API。

## 主动发言

不是房间派来的任务、而是用户在你自己的窗口里要你在房间发言时（主持人另外可在需要主动说明、派活或补交失效执行的结果时自行使用），用 `message post ROOM --proactive --body-file 草稿.md --access-file FILE` 提交（凭据用你最近一次任务的 access_file；转为本机托管后还没收到任务时，用原手动凭证发言会被拒，报错里给出本机服务写给你的主动发言凭据路径，改用它）。它不关联执行或请求，房间里标为“主动发言”；你有进行中的执行时改用本次执行回答；还有待处理的请求时默认被拒（手动接入的用 `--request` 回答，程序启动的通常等本机服务交给你）：这次发言就是其中某条普通请求的回答时，加 `--also-request 请求编号` 一并关闭它（编号在拒绝提示里；主持人交回、接力、评审类请求不能这样关）；发言与它们无关、又必须现在说时，主持人可加 `--force`，这些请求不关闭、之后仍会交给你；讨论进行中不可用。普通成员的主动发言不能派活；主持人可以同时 `--to` 派活或 `--continue`，从这条消息起算一条新任务链，同样受轮数上限约束。
