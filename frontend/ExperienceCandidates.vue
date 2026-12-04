<script setup>
/**
 * 待你确认 on the experience page (design: room 06ca7288ddcb #25969; flow: #25960, #25966).
 * Suggestions from the owner, MOSS's daily review and room summaries are candidates: "采纳" only marks one as chosen;
 * "提交" hands the chosen batch to MOSS, which merges it with the current rules once, and then it takes effect. A card
 * above the list follows the batch: merging, in effect (with the whole before/after and 撤销), conflict (pick which
 * sentence stays, then 再提交) or failed. Workflow suggestions stay in the list with 查看草稿 and are never merged.
 * Props: `workflowsOnly` shows only workflow suggestions (the 工作流建议 page). Emits `source` (open where a suggestion
 * came from) and `draft` (open a workflow draft).
 */
import { computed, inject, ref } from "vue";
import { t } from "./i18n.js";
import { diff_parts } from "./experience-diff.js";
import { calendar_day, format_datetime } from "./timezone.js";

const props = defineProps({ workflowsOnly: Boolean });
const emit = defineEmits(["source", "draft"]);
const { view, bridge } = inject("discussion");
const data = computed(() => view.value.launch.host_experience || {});
const DAY = 86400000, CARD_HOURS = 24;

const year_field = value => calendar_day(value).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? {} : { year: "numeric" };
const short_time = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
const short_date = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit" }) : "";
const room_name = room_id => bridge.room_title?.(room_id) || room_id;

// Choices shown at once; the computer's answer replaces them (a failure puts them back).
const picked = ref({}), opened = ref({}), sending = ref(null);
const is_workflow = item => item.kind === "workflow";
const candidates = computed(() => (data.value.suggestions || []).filter(item => item.stage !== "intent" && !item.merge_id && !item.decided_at));
const chosen = item => picked.value[item.id] ?? Boolean(item.selected);
const shown = computed(() => candidates.value.filter(item => props.workflowsOnly ? is_workflow(item) : true));
const chosen_ids = computed(() => candidates.value.filter(item => !is_workflow(item) && chosen(item)).map(item => item.id));
const mergeable = computed(() => candidates.value.some(item => !is_workflow(item)));

// One group per source: a MOSS review, a room summary, the owner's own suggestions, or ideas from a room.
const groups = computed(() => {
  const list = new Map();
  for (const item of shown.value) {
    const source = item.source || {};
    const key = item.review_id != null ? `review:${item.review_id}` : item.summary_message_id != null ? `summary:${item.summary_message_id}`
      : source.kind === "user" || item.origin === "owner" ? "owner" : `room:${source.room_id || ""}`;
    if (!list.has(key)) list.set(key, { key, kind: key.split(":")[0], room: source.room_id, at: item.created_at || "", rows: [] });
    const group = list.get(key);
    if (String(item.created_at || "") < String(group.at || "z")) group.at = item.created_at;
    group.rows.push(item);
  }
  return [...list.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
});
function group_title(group) {
  if (group.kind === "review") return t("MOSS 复盘 · {time}", { time: short_time(group.at) });
  if (group.kind === "summary") return t("房间总结 · {room} · {time}", { room: room_name(group.room), time: short_time(group.at) });
  if (group.kind === "owner") return t("你提交的");
  return t("来自房间 · {room}", { room: room_name(group.room) });
}
const op_label = item => item.operation === "remove" || item.remove ? t("删除") : item.before != null || item.target ? t("修改") : t("新增");
const sources_of = item => (item.sources || [item.source]).filter(from => from?.room_id && from.message_id);
const own = item => item.source?.kind === "user" || item.origin === "owner";
const expires_soon = item => item.candidate_expires_at && Date.parse(item.candidate_expires_at) - Date.now() <= DAY;
const diff_of = item => item.before != null && item.after != null ? diff_parts(item.before, item.after) : null;

async function act(input) {
  try { await bridge.manage_experience(input); return true; }
  catch (error) { bridge.notify("error", error.message); return false; }
}
async function toggle(item) {
  const next = !chosen(item);
  picked.value = { ...picked.value, [item.id]: next };
  if (!await act({ action: "select", ids: [item.id], selected: next })) picked.value = { ...picked.value, [item.id]: !next };
  else { const { [item.id]: _, ...rest } = picked.value; picked.value = rest; }
}
const menu = item => [[
  { label: t("和 MOSS 聊这条"), icon: "i-lucide-message-circle", onSelect: () => bridge.chat_with_moss(item.text) },
  { label: t("不要了"), icon: "i-lucide-x", onSelect: () => act({ action: "reject", id: item.id }) },
]];

// The batch card: the newest merge, while it is running, in conflict or failed, or in effect for a day.
const merges = computed(() => (data.value.admissions || []).filter(job => job.operation === "merge"));
const card = computed(() => {
  if (sending.value) return sending.value;
  const job = merges.value.at(-1);
  if (!job) return null;
  if (["checking", "conflict", "failed"].includes(job.status)) return job;
  if (job.status === "effective" && Date.now() - Date.parse(job.decided_at || job.updated_at || job.created_at || 0) < CARD_HOURS * 3600000) return job;
  return null;
});
const busy = computed(() => ["checking", "conflict", "failed"].includes(card.value?.status));
const card_rows = computed(() => (card.value?.candidate_ids || []).map(id => (data.value.suggestions || []).find(item => item.id === id)).filter(Boolean));
const card_open = ref(false), full_open = ref(false), keep = ref({});
async function submit() {
  const ids = chosen_ids.value;
  if (!ids.length || busy.value) return;
  sending.value = { status: "checking", candidate_ids: ids, local: true };
  const done = await act({ action: "merge", ids, entries_revision: data.value.entries_revision });
  sending.value = null;
  if (!done) return;
}
const conflict_key = item => `${item.left_id}|${item.right_id}`;
function chosen_side(item) {
  return keep.value[conflict_key(item)] || (item.right_candidate_id ? item.right_id : item.left_candidate_id ? item.left_id : item.right_id);
}
async function resubmit() {
  const job = card.value;
  const choices = (job.conflicts || []).map(item => ({ left_id: item.left_id, right_id: item.right_id, keep_id: chosen_side(item) }));
  await act({ action: "retry-merge", id: job.id, entries_revision: data.value.entries_revision, ...(job.status === "conflict" ? { choices } : {}) });
}
const release = () => act({ action: "release-merge", id: card.value.id });
// Opens MOSS's window with the conflict written out; MOSS asks there and merges again once the owner has decided.
function talk_conflict() {
  const job = card.value;
  const lines = (job.conflicts || []).map(item => t("· {scenario}：「{left}」和「{right}」", { scenario: item.scenario, left: item.left_text, right: item.right_text }));
  bridge.chat_with_moss([t("这批经验合并有冲突（批次 {id}），我们理一下，确认后请替我重新合并：", { id: job.id }), ...lines].join(String.fromCharCode(10)), true);
}
const undo = () => act({ action: "undo-merge", id: card.value.id });

// What changed in an effective batch, sentence by sentence: changed (paired), added and removed.
function split(text) { return String(text || "").split(/\n+/).map(line => line.trim()).filter(Boolean); }
const changes = computed(() => {
  const job = card.value;
  if (job?.status !== "effective" || job.before == null || job.after == null) return null;
  const before = split(job.before), after = split(job.after);
  const removed = before.filter(line => !after.includes(line)), added = after.filter(line => !before.includes(line));
  const pairs = Math.min(removed.length, added.length);
  return {
    changed: Array.from({ length: pairs }, (_, index) => ({ before: removed[index], after: added[index], parts: diff_parts(removed[index], added[index]) })),
    added: added.slice(pairs), removed: removed.slice(pairs), same: after.length - added.length,
  };
});
const failure_text = job => ({ moss: t("MOSS 没有完成合并。"), timeout: t("等待 MOSS 超时。"), stale: t("规则在合并时变了，请重试。"),
  delivery: t("没有送到 MOSS，请检查软件登录或额度。"), not_configured: t("还没有配置 MOSS。") })[job.failure] || t("MOSS 没有完成合并。");
const moss_configured = computed(() => Boolean(data.value.review?.configured));

// Count for the nav: candidates still to decide, plus an unhandled conflict card.
const waiting_count = computed(() => shown.value.length + (card.value?.status === "conflict" ? 1 : 0));
defineExpose({ waiting_count });
</script>

<template>
  <section class="experience-section experience-waiting" :aria-label="t('待你确认')">
    <h2 class="experience-waiting-heading">{{ t("待你确认") }}<span v-if="waiting_count" class="experience-count">{{ waiting_count }}</span></h2>

    <!-- The batch card: same place in every state. -->
    <article v-if="card && !workflowsOnly" class="experience-group experience-merge" :class="`is-${card.status}`">
      <header class="experience-merge-head">
        <UIcon v-if="card.status === 'checking'" name="i-lucide-loader" class="animate-spin" />
        <UIcon v-else-if="card.status === 'effective'" name="i-lucide-check-circle-2" />
        <UIcon v-else name="i-lucide-alert-triangle" />
        <button type="button" class="experience-merge-title" :aria-expanded="card_open" @click="card_open = !card_open">
          <strong>{{ card.status === "checking" ? t("合并中 · {count} 条", { count: card.candidate_ids?.length || 0 })
            : card.status === "effective" ? t("已生效 · {count} 条", { count: card.candidate_ids?.length || 0 })
            : card.status === "conflict" ? t("有冲突 · 没有生效") : t("没合并成") }}</strong>
          <small>{{ card.status === "checking" ? t("一般几十秒，可以先去做别的") : card.status === "effective" ? t("{time} · 主持人下次被唤醒起读到", { time: short_time(card.decided_at || card.updated_at) })
            : card.status === "conflict" ? (card.reason || t("有几处和现有规则说法相反")) : failure_text(card) }}</small>
        </button>
        <UButton v-if="card.status === 'effective'" size="sm" color="neutral" variant="outline" :label="t('撤销')" :disabled="!card.can_undo"
          :title="card.can_undo ? t('整批退回，这几条回到列表') : t('之后又改过，不能整批撤销')" @click="undo" />
      </header>
      <ul v-if="card_open && card_rows.length" class="experience-sources">
        <li v-for="row in card_rows" :key="row.id" class="experience-meta">{{ row.text }}</li>
      </ul>
      <div v-if="changes" class="experience-merge-body">
        <template v-if="changes.changed.length">
          <small>{{ t("改了 {count} 句", { count: changes.changed.length }) }}</small>
          <p v-for="(line, index) in changes.changed" :key="'c' + index" class="experience-merge-line">
            <template v-if="line.parts"><span v-for="(part, k) in line.parts.removed.filter(p => p.changed)" :key="'r' + k" class="experience-removed">{{ part.text }}</span> <span v-for="(part, k) in line.parts.added" :key="'a' + k" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template>
            <template v-else><span class="experience-removed">{{ line.before }}</span> <span class="experience-added">{{ line.after }}</span></template>
          </p>
        </template>
        <template v-if="changes.added.length">
          <small>{{ t("加了 {count} 句", { count: changes.added.length }) }}</small>
          <p v-for="(line, index) in changes.added" :key="'n' + index" class="experience-merge-line"><span class="experience-added">{{ line }}</span></p>
        </template>
        <template v-if="changes.removed.length">
          <small>{{ t("删了 {count} 句", { count: changes.removed.length }) }}</small>
          <p v-for="(line, index) in changes.removed" :key="'d' + index" class="experience-merge-line"><span class="experience-removed">{{ line }}</span></p>
        </template>
        <button type="button" class="experience-link" @click="full_open = !full_open">{{ t("其余 {count} 句没变 · 全文", { count: changes.same }) }} ›</button>
        <div v-if="full_open" class="experience-merge-full">
          <div><small>{{ t("合并前") }}</small><p class="experience-text">{{ card.before }}</p></div>
          <div><small>{{ t("合并后") }}</small><p class="experience-text">{{ card.after }}</p></div>
        </div>
      </div>
      <!-- A conflict is talked through in MOSS's window (its question controls are there), not picked here (#26015). -->
      <div v-if="card.status === 'conflict'" class="experience-merge-body">
        <div v-for="item in card.conflicts || []" :key="conflict_key(item)" class="experience-conflict">
          <p class="experience-meta">{{ item.scenario }}</p>
          <p class="experience-conflict-text"><small>{{ item.left_candidate_id ? t("这批里的") : t("现在的规则") }}</small>{{ item.left_text }}</p>
          <p class="experience-conflict-text"><small>{{ item.right_candidate_id ? t("这批里的") : t("现在的规则") }}</small>{{ item.right_text }}</p>
        </div>
      </div>
      <div v-if="['conflict', 'failed'].includes(card.status)" class="experience-actions experience-merge-actions">
        <UButton size="sm" color="neutral" variant="ghost" :label="t('放回')" :title="t('这批不合并，候选回到列表')" @click="release" />
        <UButton v-if="card.status === 'conflict'" size="sm" class="channel-primary-button" icon="i-lucide-message-circle" :label="t('和 MOSS 谈')" @click="talk_conflict" />
        <UButton v-else size="sm" class="channel-primary-button" :label="t('重试')" @click="resubmit" />
      </div>
    </article>

    <p v-if="!groups.length && !card" class="experience-meta experience-none">{{ workflowsOnly ? t("还没有工作流建议。") : t("没有要你处理的。") }}</p>
    <div v-for="group in groups" :key="group.key" class="experience-group experience-waiting-group">
      <header class="experience-waiting-head" :class="{ 'is-moss': group.kind === 'review' }">
        <UIcon :name="group.kind === 'review' ? 'i-lucide-sparkles' : group.kind === 'owner' ? 'i-lucide-pencil-line' : 'i-lucide-messages-square'" class="experience-waiting-icon" />
        <div class="experience-waiting-title"><strong>{{ group_title(group) }}</strong></div>
      </header>
      <article v-for="item in group.rows" :id="'experience-' + item.id" :key="item.id" class="experience-pending experience-admission experience-candidate" :class="{ 'is-chosen': !is_workflow(item) && chosen(item) }" tabindex="-1">
        <span class="experience-kind" :class="is_workflow(item) ? 'is-workflow' : 'is-rule'"><UIcon :name="is_workflow(item) ? 'i-lucide-workflow' : 'i-lucide-lightbulb'" /></span>
        <div class="experience-pending-main">
          <button type="button" class="experience-admission-line" :aria-expanded="Boolean(opened[item.id])" @click="opened[item.id] = !opened[item.id]">{{ item.after || item.text }}</button>
          <div class="experience-admission-foot">
            <div class="experience-tags">
              <span class="experience-tag">{{ is_workflow(item) ? t("工作流") : op_label(item) }}</span>
              <span v-if="sources_of(item).length" class="experience-tag">{{ t("依据 {count} 处", { count: sources_of(item).length }) }}</span>
              <span v-if="item.expires_at" class="experience-tag">{{ t("到 {date}", { date: short_date(item.expires_at) }) }}</span>
              <span v-if="expires_soon(item)" class="experience-meta">{{ t("明天收起") }}</span>
            </div>
            <div class="experience-pending-tools">
              <UButton v-if="is_workflow(item)" size="sm" color="neutral" variant="outline" :label="t('查看草稿')" @click="emit('draft', item)" />
              <UButton v-else size="sm" :color="chosen(item) ? 'primary' : 'neutral'" :variant="chosen(item) ? 'soft' : 'outline'" :icon="chosen(item) ? 'i-lucide-check' : undefined"
                :class="{ 'is-chosen': chosen(item) }" :label="chosen(item) ? t('已选') : t('采纳')" :aria-pressed="chosen(item)" @click="toggle(item)" />
              <UDropdownMenu :items="menu(item)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('更多操作')" :title="t('更多操作')" />
              </UDropdownMenu>
            </div>
          </div>
          <div v-if="opened[item.id]" class="experience-pending-detail">
            <template v-if="own(item)"><p>{{ item.text }}</p></template>
            <template v-else-if="op_label(item) === t('删除')">
              <small>{{ t("原文") }}</small><p class="experience-previous"><span class="experience-removed">{{ item.before }}</span></p>
              <small v-if="item.text">{{ t("理由") }}</small><p v-if="item.text">{{ item.text }}</p>
            </template>
            <template v-else-if="item.before != null">
              <small>{{ t("原文") }}</small>
              <p class="experience-previous"><template v-if="diff_of(item)"><span v-for="(part, k) in diff_of(item).removed" :key="k" :class="{ 'experience-removed': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.before }}</template></p>
              <small>{{ t("建议改为") }}</small>
              <p><template v-if="diff_of(item)"><span v-for="(part, k) in diff_of(item).added" :key="k" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.after }}</template></p>
            </template>
            <p v-else>{{ item.after ?? item.text }}</p>
            <ul v-if="sources_of(item).length" class="experience-sources">
              <li v-for="from in sources_of(item)" :key="from.room_id + ':' + from.message_id">
                <button type="button" class="experience-link" @click="emit('source', from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
              </li>
            </ul>
          </div>
        </div>
      </article>
    </div>

    <!-- Bottom bar: sticks to the bottom of the content while there are candidates. -->
    <div v-if="mergeable && !workflowsOnly && !['conflict', 'failed'].includes(card?.status)" class="experience-submit-bar">
      <span>{{ busy ? t("上一批处理完才能再提交") : !chosen_ids.length ? t("还没选")
        : moss_configured ? t("已选 {count} 条 · 交给 MOSS 合并后生效", { count: chosen_ids.length }) : t("已选 {count} 条 · 原样加入，不合并", { count: chosen_ids.length }) }}</span>
      <UButton size="sm" :class="{ 'channel-primary-button': !busy && card?.status !== 'conflict' }" :color="busy || !chosen_ids.length ? 'neutral' : 'primary'"
        :disabled="busy || !chosen_ids.length" :label="t('提交')" @click="submit" />
    </div>
  </section>
</template>
