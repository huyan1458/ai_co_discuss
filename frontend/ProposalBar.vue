<script>
import { shallowReactive } from "vue";

// A card may leave the rendered transcript while its worktree action is still in flight.
const operations = shallowReactive(new Map());
</script>

<script setup>
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";

const props = defineProps({
  roomId: { type: String, required: true },
  executionId: { type: Number, required: true },
  proposal: { type: Object, required: true },
});
const emit = defineEmits(["reissue"]);
const { bridge, view } = inject("discussion");
const key = computed(() => JSON.stringify([view.value.file_cache_scope, props.roomId, props.executionId]));
const can_manage = computed(() => Boolean(!view.value.share && view.value.access?.can_manage));
const snapshot = computed(() => JSON.stringify([props.proposal.status, props.proposal.proposal_revision]));
const operation = computed(() => {
  const value = operations.get(key.value);
  return value?.busy || value?.snapshot === snapshot.value ? value : null;
});
watch([key, snapshot], ([id, revision]) => {
  const value = operations.get(id);
  if (value && !value.busy && value.snapshot !== revision) operations.delete(id);
}, { immediate: true });
const status = computed(() => operation.value?.status || props.proposal.status);
const conflicts = computed(() => operation.value?.conflicts || []);
const busy = computed(() => operation.value?.busy);
const confirmation = ref(null);
const confirm_open = ref(false);
const terminal = computed(() => ["superseded", "withdrawn", "cancelled"].includes(status.value));
const action = computed(() => ["applied", "reverting"].includes(status.value) ||
  (status.value === "applying" && conflicts.value.length) ? "revert" : "apply");
const action_label = computed(() => conflicts.value.length && action.value === "apply" ? t("请成员重出")
  : action.value === "revert" ? t("撤销应用") : t("应用到工作区"));
const status_label = computed(() => {
  if (busy.value) return busy.value === "revert" ? t("撤销中") : t("应用中");
  if (conflicts.value.length) return t("本地文件已变动");
  return {
    proposed: t("待应用"), applying: t("应用未完成"), reverting: t("撤销未完成"), applied: t("已应用"), reverted: t("已撤销应用"),
    superseded: t("已被新提案取代"), withdrawn: t("已撤回"), cancelled: t("已撤回"),
  }[status.value] || t("待应用");
});

function affected_paths(items) {
  return [...new Set((items || []).map(item => typeof item === "string" ? item : item?.path).filter(Boolean))];
}

function record_conflicts(context, items, status) {
  if (items?.some(item => typeof item === "object" && item?.reason !== "modified")) return false;
  const paths = affected_paths(items);
  if (!paths.length) return false;
  operations.set(context.key, { snapshot: context.key === key.value && props.proposal.status === status ? snapshot.value : context.snapshot, conflicts: paths, status });
  return true;
}

async function start() {
  if (!can_manage.value || terminal.value || busy.value) return;
  if (conflicts.value.length && action.value === "apply") return emit("reissue", conflicts.value);
  const context = { key: key.value, snapshot: snapshot.value, roomId: props.roomId, executionId: props.executionId, op: action.value };
  operations.set(context.key, { snapshot: context.snapshot, busy: context.op });
  try {
    const result = await bridge.room_patch(context.roomId, context.executionId, "check");
    const blocked = context.op === "apply" ? !result.can_apply : !result.can_revert;
    if (blocked && record_conflicts(context, result.conflicts, result.status)) return;
    if (blocked || !result.worktree_revision) throw new Error(t("当前无法执行此提案操作"));
    context.revision = result.worktree_revision;
    if (context.op === "apply" && result.requires_confirm) {
      if (!mounted || context.key !== key.value || !can_manage.value) return operations.delete(context.key);
      confirmation.value = { context, items: affected_paths(result.high_sensitivity_files) };
      confirm_open.value = true;
      return;
    }
    await perform(context);
  } catch (error) { finish_error(context, error); }
}

function finish_error(context, error) {
  if (record_conflicts(context, error.conflicts)) return;
  operations.delete(context.key);
  bridge.notify("error", error.message);
}

async function perform(context) {
  try {
    const result = await bridge.room_patch(context.roomId, context.executionId, context.op, context.revision);
    const skipped = affected_paths(result.skipped_modified);
    const reverted = context.op === "revert";
    const next = result.status || (reverted ? "reverted" : "applied");
    const current = props.proposal.status;
    if (context.key === key.value && (current === next || terminal.value)) operations.delete(context.key);
    else operations.set(context.key, { snapshot: context.key === key.value && ["applying", "reverting"].includes(current) ? snapshot.value : context.snapshot, status: next });
    if (skipped.length) bridge.notify("warning", t("已保留后来修改的文件：{files}", { files: skipped.join("、") }));
    else bridge.notify("info", reverted ? t("已撤销应用") : t("提案已应用到工作区"));
  } catch (error) { finish_error(context, error); }
}

function cancel_confirmation() {
  if (!confirmation.value) return;
  operations.delete(confirmation.value.context.key);
  confirmation.value = null;
}

function confirm() {
  const context = confirmation.value?.context;
  if (!context || !can_manage.value || context.key !== key.value || context.snapshot !== snapshot.value) return cancel_confirmation();
  confirmation.value = null;
  void perform(context);
}

let mounted = true;
watch(confirm_open, (open) => { if (!open) cancel_confirmation(); });
watch([key, snapshot, can_manage], () => {
  if (confirmation.value) confirm_open.value = false;
});
onBeforeUnmount(() => { mounted = false; cancel_confirmation(); });
</script>

<template>
  <div v-if="!view.share" class="proposal-bar">
    <div class="proposal-status" role="status">
      <UPopover v-if="can_manage && conflicts.length">
        <UButton variant="link" color="warning" size="xs" :label="status_label" icon="i-lucide-triangle-alert" />
        <template #content>
          <ul class="proposal-conflicts">
            <li v-for="path in conflicts" :key="path">{{ path }}</li>
          </ul>
        </template>
      </UPopover>
      <span v-else :title="status_label">{{ status_label }}</span>
    </div>
    <span class="proposal-button" :title="!can_manage ? t('只有房主可应用或撤销提案') : undefined">
      <UButton size="xs" :label="action_label" :disabled="!can_manage || terminal || Boolean(busy)"
        :aria-description="!can_manage ? t('只有房主可应用或撤销提案') : undefined" @click="start" />
    </span>
    <ConfirmDialog v-model:open="confirm_open" :title="t('应用到工作区')" :confirm-label="t('应用到工作区')"
      :description="t('提案涉及高敏路径，或同一目录中有成员正在写入。确认继续应用吗？')"
      :items="confirmation?.items || []" @confirm="confirm" />
  </div>
</template>

<style scoped>
.proposal-bar { box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; height: 32px; padding-inline: 6px; }
.proposal-status { display: flex; align-items: center; flex: 1; min-width: 0; height: 26px; overflow: hidden; color: var(--ui-text-toned); }
.proposal-status > span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.proposal-button { flex: 0 0 12em; max-width: 60%; }
.proposal-button :deep(button) { width: 100%; justify-content: center; white-space: nowrap; }
.proposal-conflicts { max-width: min(36rem, 85vw); max-height: 40vh; overflow: auto; padding: 8px 12px; overflow-wrap: anywhere; font-family: monospace; }
</style>
