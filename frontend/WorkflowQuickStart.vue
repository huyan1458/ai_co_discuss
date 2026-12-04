<script setup>
/**
 * The blank room's workflow choice (#24780): under the room's title, the workflows this room can use, by category.
 * A workflow with no cards is enabled at once; one that brings members opens the invitation dialog for its cards, where
 * one confirmation invites them and enables it. The room decides when this shows (ChannelDiscussion.vue).
 * `items` are the room's project workflows and the global ones; `loading` shows the same layout as placeholders.
 * `disabled` (the room still being created) shows the same choice without taking a pick, so opening the room moves nothing.
 */
import { computed, inject, ref } from "vue";
import InviteDialog from "./InviteDialog.vue";
import WorkflowPicker from "./WorkflowPicker.vue";
import { picker_candidates } from "./workflow-categories.js";
import { workflow_key } from "./workflow-library.js";
import { t } from "./i18n.js";

const props = defineProps({ items: { type: Array, default: () => [] }, loading: Boolean, disabled: Boolean });
const { act, is_running } = inject("discussion");
const candidates = computed(() => picker_candidates(props.items));
const inviting = ref(false), invite_key = ref("");

/** Enable a workflow without cards here and now; otherwise confirm its members once in the invitation dialog. */
function pick(item) {
  if (props.disabled || is_running("enable_room_workflow")) return;
  if (item.cards) { invite_key.value = workflow_key(item); inviting.value = true; return; }
  act("enable_room_workflow", { id: item.id, scope: item.scope, ...(item.scope === "project" ? { project_id: item.project_id } : {}), members: {} });
}
</script>

<template>
  <section v-if="loading || candidates.length" class="workflow-quick-start" :aria-label="t('选一个工作流开始')" :inert="disabled || undefined">
    <p class="workflow-quick-start-title">{{ t("选一个工作流开始") }}</p>
    <WorkflowPicker :items="candidates" :loading="loading" max-height="var(--quick-start-cards, min(36vh, 330px))" @pick="pick" />
    <InviteDialog v-model:open="inviting" :workflow-id="invite_key" @update:open="(value) => { if (!value) invite_key = ''; }" />
  </section>
</template>

<style scoped>
.workflow-quick-start { display: grid; gap: 10px; width: 100%; text-align: left; }
.workflow-quick-start-title { margin: 0; color: var(--ui-text-muted); font-size: 13px; }
</style>
