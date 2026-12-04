<script setup>
/**
 * "Save as template", shared by the new-room form and a room's 房间 page: name the template, see what it keeps, and
 * choose whether it keeps the project directories and becomes the default. `source` says where the settings come from.
 */
import { computed, inject, ref, watch } from "vue";
import LoadingOrb from "./loading/LoadingOrb.vue";
import { format_duration } from "./LimitPicker.vue";
import { t } from "./i18n.js";

const props = defineProps({
  // "create" captures the new-room form; "room" captures the current room's settings.
  source: { type: String, default: "create" },
  // The source's main project directory; without one the directory checkbox is not offered.
  directory: { type: String, default: "" },
  start_new: { type: Boolean, default: false },
});
const open = defineModel("open", { type: Boolean, default: false });
const { view, bridge } = inject("discussion");
const NAME_MAX = 60;

const templates = computed(() => view.value.launch.room_templates || []);
const default_id = computed(() => view.value.launch.default_room_template_id || "");
// Only the new-room form knows which template it was filled from.
const active = computed(() => props.source === "create" ? templates.value.find((item) => item.id === view.value.active_room_template_id) || null : null);

const target = ref("new");
const name = ref("");
const include_directories = ref(false);
const set_default = ref(false);
const draft = ref(null);
const loading = ref(false);
const load_error = ref("");
const saving = ref(false);
// Each opening and closing starts a new epoch: a late answer from an earlier one changes nothing.
let dialog_epoch = 0;
let draft_request = 0;
// The room the dialog was opened for; saving never reads another room.
let opened_room_id = "";

const trimmed = computed(() => name.value.trim());
const overwriting = computed(() => target.value === "overwrite" && Boolean(active.value));
const overwriting_default = computed(() => overwriting.value && active.value.id === default_id.value);
const active_label = computed(() => active.value?.id === "default" && active.value.name === "默认" ? t("默认") : active.value?.name || "");

/** Read the settings to save; a room is read again when saving, so the summary is only a preview. */
async function capture(include) {
  if (props.source === "create") return bridge.capture_create_template_draft({ include_directories: include });
  return bridge.capture_room_template_draft({ include_directories: include, room_id: opened_room_id });
}

async function refresh_draft() {
  const request = ++draft_request;
  loading.value = true;
  load_error.value = "";
  let next = null, error = "";
  try {
    next = await capture(include_directories.value);
    if (!next) error = t("房间已切换或无法读取设置");
  } catch (failure) {
    error = failure?.message || t("无法读取设置");
  }
  if (request !== draft_request) return;
  draft.value = next;
  load_error.value = error;
  loading.value = false;
}

watch(open, (value) => {
  dialog_epoch++;
  draft_request++;
  saving.value = false;
  if (!value) return;
  opened_room_id = props.source === "room" ? view.value.room?.id || "" : "";
  const overwrite = Boolean(active.value && !props.start_new);
  choose_target(overwrite ? "overwrite" : "new");
  include_directories.value = Boolean(overwrite && active.value.include_directories && props.directory);
  draft.value = null;
  refresh_draft();
});
watch(include_directories, () => { if (open.value) refresh_draft(); });

/** Switching between a new template and updating the current one starts from that choice's name and default. */
function choose_target(value) {
  target.value = value;
  name.value = value === "overwrite" ? active_label.value : "";
  set_default.value = value === "overwrite" && active.value?.id === default_id.value;
}

const DRIVE_LABELS = { free: t("创建后不开启讨论或 Goal"), discussion: t("创建后开启讨论"), goal: t("创建后开启 Goal") };
const limit_text = (count, unit_text, unlimited_text) => count ? unit_text : unlimited_text;

/** What the template keeps, one row each, so the user sees it before saving. */
const summary = computed(() => {
  const value = draft.value;
  if (!value) return [];
  const members = value.members || [];
  const rows = [{
    label: t("成员"),
    text: members.length
      ? value.host ? t("{count} 位，{host} 主持", { count: members.length, host: bridge.display_name(value.host) }) : t("{count} 位，未指定主持人", { count: members.length })
      : t("不含成员，只套用设置"),
  }];
  let drive = DRIVE_LABELS[value.drive] || DRIVE_LABELS.free;
  if (value.drive === "discussion") {
    drive = t("创建后开启讨论：{rounds}，{minutes}", {
      rounds: limit_text(value.max_rounds, t("{count} 轮", { count: value.max_rounds }), t("不限轮次")),
      minutes: limit_text(value.max_minutes, format_duration(value.max_minutes), t("不限时长")),
    });
  }
  rows.push({ label: t("协作方式"), text: drive });
  rows.push({ label: t("主持人权限"), text: value.host_workflows ? t("完整权限已开启") : t("未开启完整权限") });
  rows.push({
    label: t("上限"),
    text: t("连续派活 {rounds}，API 请求 {requests}", {
      rounds: limit_text(value.chain_rounds, t("{count} 轮", { count: value.chain_rounds }), t("不限")),
      requests: limit_text(value.api_max_requests, t("{count} 次", { count: value.api_max_requests }), t("不限")),
    }),
  });
  rows.push({ label: t("智能调度"), text: value.scheduler?.enabled ? t("已开启") : t("未开启") });
  rows.push({ label: t("生图"), text: value.image_generation ? t("已开启") : t("未开启") });
  return rows;
});

/** Every directory the template keeps, with the access the room gives it (an extra directory may be read-only). */
const directories = computed(() => {
  const value = draft.value;
  if (!value?.include_directories || !value.cwd) return [];
  const extras = (value.extra_directories || []).map((item) => typeof item === "string" ? { path: item, access: "" } : item);
  return [{ path: value.cwd, note: t("主目录") }, ...extras.map((item) => ({ path: item.path, note: item.access === "read" ? t("只读") : t("可写") }))];
});

const savable = computed(() => Boolean(trimmed.value) && Boolean(draft.value) && !saving.value && !loading.value);

async function save() {
  if (!savable.value) return;
  // Fix everything the save needs now: the dialog may be closed or reopened before it finishes.
  const epoch = dialog_epoch;
  const fixed = { name: overwriting.value && trimmed.value === active_label.value ? active.value.name : trimmed.value,
    id: overwriting.value ? active.value.id : "", include: include_directories.value, make_default: overwriting_default.value || Boolean(set_default.value) };
  saving.value = true;
  try {
    // A room is read again at saving time, so a change made while the dialog was open is not lost.
    const template = await capture(fixed.include);
    if (epoch !== dialog_epoch) return;
    if (!template) {
      bridge.notify("error", t("房间已切换或无法读取设置，模板没有保存"));
      return;
    }
    // One write: the computer clears the default only if it still points at this template.
    await bridge.save_room_template({ ...(fixed.id ? { id: fixed.id } : {}), name: fixed.name, template, set_default: fixed.make_default });
    bridge.notify("info", fixed.id ? t("已更新模板「{name}」", { name: fixed.name }) : t("已保存模板「{name}」", { name: fixed.name }));
    if (epoch === dialog_epoch) open.value = false;
  } catch (error) {
    bridge.notify("error", error.message);
  } finally {
    if (epoch === dialog_epoch) saving.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('存为模板')" :description="source === 'room' ? t('把这个房间的成员与协作设置存成模板，新建房间时一键套用。') : t('把当前表单的成员与协作设置存成模板，下次新建房间一键套用。')"
    :content="{ onInteractOutside: (event) => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal room-template-modal', body: 'dialog-body' }">
    <template #body>
      <form class="room-template-form" @submit.prevent="save">
        <div v-if="active" class="room-template-target">
          <div class="expert-card-modes" role="radiogroup" :aria-label="t('保存方式')">
            <button type="button" role="radio" :aria-checked="target === 'overwrite'" :title="active_label" @click="choose_target('overwrite')">{{ t("覆盖「{name}」", { name: active_label }) }}</button>
            <button type="button" role="radio" :aria-checked="target === 'new'" @click="choose_target('new')">{{ t("新建模板") }}</button>
          </div>
        </div>
        <UFormField :label="t('模板名称')">
          <UInput v-model="name" autofocus class="w-full" :maxlength="NAME_MAX" :placeholder="t('例如：日常协作、代码评审')" :aria-label="t('模板名称')" />
        </UFormField>

        <section class="room-template-summary" :aria-label="t('模板内容')" :aria-busy="loading">
          <h4>{{ t("将保存") }}</h4>
          <template v-if="summary.length">
            <dl>
              <div v-for="row in summary" :key="row.label"><dt>{{ row.label }}</dt><dd :title="row.text">{{ row.text }}</dd></div>
              <div v-if="directories.length"><dt>{{ t("项目目录") }}</dt><dd class="room-template-directories">
                <span v-for="item in directories" :key="item.path"><code>{{ item.path }}</code><small>{{ item.note }}</small></span></dd></div>
            </dl>
          </template>
          <div v-else-if="load_error" class="room-template-state is-error" role="alert">
            <UIcon name="i-lucide-circle-alert" /><span>{{ load_error }}</span>
            <UButton :label="t('重试')" icon="i-lucide-rotate-cw" size="xs" color="neutral" variant="soft" @click="refresh_draft" />
          </div>
          <div v-else class="room-template-state"><LoadingOrb state="working" :size="20" inline :label="t('正在读取设置…')" /></div>
          <p class="room-template-note">{{ source === 'room' ? t('成员按当前的软件、模型与强度保存，不含专属提示词和预设来源；不保存话题名称、讨论目标、密钥与自动销毁。') : t('不保存话题名称、讨论目标、密钥与自动销毁。') }}</p>
        </section>

        <div class="room-template-options">
          <UCheckbox v-if="directory" v-model="include_directories" :label="t('含项目目录')" :description="t('同时保存主目录 {path}、其他项目目录及各自的只读或可写权限；默认不存，套用时沿用表单里的目录。', { path: directory })" />
          <UCheckbox :model-value="overwriting_default || set_default" :disabled="overwriting_default" :label="t('设为默认模板')"
            :description="overwriting_default ? t('当前已是默认模板；如需更换，请将其他模板设为默认。') : t('新房间、快速创建与 MOSS 建房自动沿用；建房时的临时改动不会改写默认模板。')"
            @update:model-value="set_default = Boolean($event)" />
        </div>

        <div class="dialog-actions">
          <UButton :label="t('取消')" color="neutral" variant="ghost" @click="open = false" />
          <UButton type="submit" :label="overwriting ? t('更新模板') : t('保存模板')" class="channel-primary-button" :disabled="!savable" :loading="saving" />
        </div>
      </form>
    </template>
  </UModal>
</template>

<style scoped>
.room-template-form { display: grid; gap: 14px; }
.room-template-target .expert-card-modes { width: 100%; }
.room-template-target .expert-card-modes button { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.room-template-target:lang(en) .expert-card-modes > button { padding-inline: 4px; white-space: normal; overflow-wrap: anywhere; }
.room-template-summary { padding: 10px 12px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: color-mix(in srgb, var(--ui-bg-elevated) 45%, transparent); }
.room-template-summary h4 { margin: 0 0 6px; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; }
.room-template-summary dl { display: grid; gap: 4px; margin: 0; }
.room-template-summary dl > div { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 8px; font-size: 12px; line-height: 1.6; }
.room-template-summary dt { color: var(--ui-text-dimmed); }
.room-template-summary dd { min-width: 0; margin: 0; overflow: hidden; color: var(--ui-text-toned); white-space: nowrap; text-overflow: ellipsis; }
/* Paths wrap inside the dialog instead of widening it; each directory says whether it is the main one or its access. */
.room-template-summary dd.room-template-directories { display: grid; gap: 3px; white-space: normal; }
.room-template-directories > span { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.room-template-directories code { min-width: 0; overflow-wrap: anywhere; font-size: 11px; }
.room-template-directories small { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 11px; }
/* Loading and failure hold roughly the summary's height so the dialog does not jump when it arrives. */
.room-template-state { display: flex; align-items: center; gap: 6px; min-height: 120px; margin: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.room-template-state > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; }
.room-template-state.is-error { flex-wrap: wrap; color: var(--ui-error); }
.room-template-state.is-error > span { flex: 1; min-width: 0; }
.room-template-note { margin: 8px 0 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 1.6; }
.room-template-options { display: grid; gap: 10px; }
.room-template-options :deep([data-slot="description"]) { overflow-wrap: anywhere; }

@media (max-width: 600px) {
  .room-template-summary dl > div { grid-template-columns: 78px minmax(0, 1fr); }
}
</style>
