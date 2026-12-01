---
name: rooms-overview
description: "用户询问平台或房间状态时，只读汇总同站点项目房间的进度、失败和待用户处理的事项。For platform or room status requests, provide a read-only overview of project room progress, failures and items awaiting the user on the same site."
---

# 查看各房间现在怎么样 / Review project rooms

仅在用户询问平台状态、房间总览或明确调用技能时使用。用请求者的语言回答。

1. 用 `codiscuss room list` 获取同站点房间，排除系统房间（`system_kind` 非空）和存档房间，除非用户明确询问存档。按 `attention` 汇总项目房间数量和状态，优先列待用户处理（`waiting_user`）、失败（`failed`）与额度待恢复（`quota`）、再列进行中（`running`）。缺字段时不把未知当作空闲。
2. 仅在标记房间需要补充待处理事项、执行详情或定位引用时，按需 `codiscuss room view ROOM`。常规总览不查事件记录，也不检查平台配置。
3. 每条给出房间链接及编号（`SITE/?room=ROOM`），有依据时附原消息编号或消息链接；没有关联消息时注明，可附已核实的执行或事件编号。不编造链接或编号。

只读同站点现有记录。不跨房发消息、派活或修改状态。未读到或拒绝访问的内容标为未核实。
