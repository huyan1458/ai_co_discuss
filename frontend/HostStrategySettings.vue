<script setup>
/**
 * 主持策略: one row of chips (the four built-in strategies, then the user's own after a divider) and 编辑 to open the
 * text under it. The new-room panel and the room page's 协作设置 share this component.
 * The room keeps only the text: a chip lights when the text equals its text exactly, and none lights for edited text.
 * Props: `modelValue` (the text), `disabled`, `loose` (the new-room panel's spacing). Emits `update:modelValue`.
 * The user's own strategies live on the computer (`view.host_strategies`), saved and deleted through the bridge.
 */
import { computed, inject, ref, watch } from "vue";
import * as expert_prompts from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

const props = defineProps({ modelValue: { type: String, default: "" }, disabled: Boolean, loose: Boolean });
const emit = defineEmits(["update:modelValue"]);
const { view, bridge } = inject("discussion");

const MAX_TEXT = 4000;
const MAX_NAME = 40;
const MAX_PRESETS = 20;
// Same structure as runner/expert_prompts.mjs BUILTIN_HOST_STRATEGIES, used until that export exists.
const FALLBACK_STRATEGIES = [
  { id: "balanced", label: "均衡", summary: "按事情大小，主持人按全局提示词自行拿捏", text: "" },
  { id: "fast", label: "求快", summary: "先拿到可用结果，单人一轮直出、常规免审", text: "时间优先：轻量改动直接做完；需要外派时只派一位最快能胜任的成员一轮交付，同一需求不拆给多人并行。常规改动不另派独立审查，由执行者自检后直接交（触碰权限、数据、协议底线时仅做 1 名跨厂快审锁清单加最多 1 次定点复验）。做完即交付，不自行追加检查轮。" },
  { id: "deep", label: "深入", summary: "不赶时间一次做对，长考整包、双快审加终验", text: "质量优先、不赶时间：正式功能先通读上下游调用链、测试与文档规范再动手；主刀选综合完成度最高、允许长考的模型整包一次做全，不切碎轮次。功能改动交两家不同厂商的快速审查模型并行首审并一次锁死必改清单（不用长考慢模型跑同步审查），仅高危破坏与回归派修且按增量最多复验 2 次封顶。涉及界面或跨端联动时，在静态审查清零后的最终签收阶段做一次真实浏览器或真机核验。" },
  { id: "frugal", label: "省 Token", summary: "严控开销，轻活自做、多步固定单人保缓存", text: "省用优先：数步内无需重跑测试套件的轻量改动直接自做；多步编码与测试固定外派同一位高性价比可写成员复用会话一轮完成，不并行独立观点。只读目标文件与直接调用签名，不通读无关目录；常规改动只自检，不用高单价模型（触碰权限、数据、协议底线时仅做 1 名跨厂快审加最多 1 次定点复验）。" },
];
// Interface words per built-in id; the strategy text itself is what the host reads and is not translated.
const LABELS = { balanced: t("均衡"), fast: t("求快"), deep: t("深入"), frugal: t("省 Token") };
const SUMMARIES = {
  balanced: t("按事情大小，主持人按全局提示词自行拿捏"),
  fast: t("先拿到可用结果，单人一轮直出、常规免审"),
  deep: t("不赶时间一次做对，长考整包、双快审加终验"),
  frugal: t("严控开销，轻活自做、多步固定单人保缓存"),
};
// Names a personal strategy may not take, so its chip is never confused with a built-in one.
const RESERVED_NAMES = ["均衡", "求快", "深入", "省 Token", "Balanced", "Fast", "Thorough", "Save tokens"];

const builtins = (Array.isArray(expert_prompts.BUILTIN_HOST_STRATEGIES) && expert_prompts.BUILTIN_HOST_STRATEGIES.length
  ? expert_prompts.BUILTIN_HOST_STRATEGIES : FALLBACK_STRATEGIES)
  .map((item) => ({ key: item.id, id: item.id, label: LABELS[item.id] || item.label, summary: SUMMARIES[item.id] || item.summary, text: item.text || "" }));
const personal = computed(() => (view.value.host_strategies || [])
  .filter((item) => item && typeof item.name === "string" && typeof item.text === "string")
  .map((item) => ({ key: `personal:${item.name}`, name: item.name, label: item.name, text: item.text })));
// Saving and deleting personal strategies goes to the computer, directly or through the paired one.
const can_save = computed(() => Boolean(view.value.launch?.available || view.value.launch?.remote));

const current = computed(() => props.modelValue || "");
const normalized = (text) => String(text || "").trim();
/** The chip whose text is the current text: a built-in first, then a personal one; "" for edited text. */
const matched = computed(() => {
  const text = normalized(current.value);
  return builtins.find((item) => normalized(item.text) === text)?.key
    || personal.value.find((item) => normalized(item.text) === text)?.key || "";
});
const matched_item = computed(() => [...builtins, ...personal.value].find((item) => item.key === matched.value) || null);
const note = computed(() => {
  const item = matched_item.value;
  if (!item) return t("已自定义 · 切换档位将覆盖当前内容");
  return item.summary || t("个人策略「{name}」", { name: item.name });
});

const editing = ref(false);
const draft = ref(current.value);
const focused = ref(false);
// What another device or a template wrote shows in the box unless the user is typing in it.
watch(current, (text) => { if (!focused.value) draft.value = text; });

/** Switch to a chip's text; dropping edited text offers it back once. */
function choose(item) {
  if (props.disabled || normalized(item.text) === normalized(current.value)) return;
  const previous = current.value;
  const dropped = !matched.value && normalized(previous);
  draft.value = item.text;
  emit("update:modelValue", item.text);
  if (dropped) bridge.notify("info", t("已换成「{name}」，原来的自定义内容已丢弃", { name: item.label }),
    { actions: [{ label: t("恢复"), onClick: () => { draft.value = previous; emit("update:modelValue", previous); } }] });
}

/** Save the box's text when it loses focus, only when it changed. */
function commit() {
  focused.value = false;
  const text = draft.value.length > MAX_TEXT ? draft.value.slice(0, MAX_TEXT) : draft.value;
  if (normalized(text) !== normalized(current.value)) emit("update:modelValue", normalized(text));
}

const naming = ref(false);
const preset_name = ref("");
/** Open the name field in place, suggesting the strategy the text came from. */
function start_naming() {
  preset_name.value = matched_item.value?.name || "";
  naming.value = true;
}

/** Names are compared the way the computer compares them: trimmed and without regard to letter case. */
const name_key = (name) => String(name ?? "").trim().toLowerCase();
const RESERVED_KEYS = new Set(RESERVED_NAMES.map(name_key));

/** Why a name cannot be used, or "" when it can. */
function name_problem(name) {
  if (!name) return t("请填写策略名称");
  if (name.length > MAX_NAME) return t("策略名称最多 {count} 个字", { count: MAX_NAME });
  if (RESERVED_KEYS.has(name_key(name))) return t("不能与内置策略同名");
  const exists = personal.value.some((item) => name_key(item.name) === name_key(name));
  if (!exists && personal.value.length >= MAX_PRESETS) return t("个人策略最多 {count} 条，请先删除不用的", { count: MAX_PRESETS });
  return "";
}

/** Save the box's text under the typed name; the same name, in any letter case, overwrites. */
async function save_preset() {
  const name = normalized(preset_name.value);
  const text = normalized(draft.value);
  const problem = name_problem(name) || (!text ? t("策略内容为空，无法保存") : "");
  if (problem) { bridge.notify("warning", problem); return; }
  const overwrite = personal.value.some((item) => name_key(item.name) === name_key(name));
  naming.value = false;
  if (normalized(current.value) !== text) emit("update:modelValue", text);
  const saved = await bridge.save_host_strategy_preset?.(name, text);
  if (saved !== false) bridge.notify("info", overwrite ? t("已覆盖个人策略「{name}」", { name }) : t("已存为个人策略「{name}」", { name }));
}

/** Delete one personal strategy; a room already using its text keeps the text. */
async function remove_preset(item) {
  const removed = await bridge.delete_host_strategy_preset?.(item.name);
  if (removed !== false) bridge.notify("info", t("已删除个人策略「{name}」", { name: item.name }), {
    actions: [{ label: t("恢复"), onClick: () => bridge.save_host_strategy_preset?.(item.name, item.text) }] });
}
</script>

<template>
  <div class="host-strategy" :class="{ 'is-loose': loose }">
    <div class="host-strategy-row">
      <div class="host-strategy-chips" role="radiogroup" :aria-label="t('主持策略')">
        <button v-for="item in builtins" :key="item.key" type="button" role="radio" class="host-strategy-chip" :class="{ 'is-selected': matched === item.key }"
          :aria-checked="matched === item.key" :disabled="disabled" :title="item.summary" @click="choose(item)">{{ item.label }}</button>
        <span v-if="personal.length" class="host-strategy-divider" aria-hidden="true" />
        <span v-for="item in personal" :key="item.key" class="host-strategy-personal">
          <button type="button" role="radio" class="host-strategy-chip" :class="{ 'is-selected': matched === item.key, 'has-remove': editing && can_save && !disabled }"
            :aria-checked="matched === item.key" :disabled="disabled" :title="item.text" @click="choose(item)">{{ item.label }}</button>
          <button v-if="editing && can_save && !disabled" type="button" class="host-strategy-remove" :aria-label="t('删除个人策略「{name}」', { name: item.name })"
            :title="t('删除个人策略')" @click="remove_preset(item)"><UIcon name="i-lucide-x" /></button>
        </span>
      </div>
      <UButton class="host-strategy-edit" :icon="editing ? 'i-lucide-chevron-up' : 'i-lucide-pencil'" :label="editing ? t('收起') : t('编辑')" size="xs" color="neutral" variant="ghost"
        :disabled="disabled" :aria-expanded="editing" :aria-label="editing ? t('收起主持策略') : t('编辑主持策略')" @click="editing = !editing" />
    </div>
    <p class="host-strategy-note" :class="{ 'is-custom': !matched_item }" :title="note">{{ note }}</p>
    <div v-if="editing && !disabled" class="host-strategy-editor">
      <UTextarea :model-value="draft" :maxlength="MAX_TEXT" :rows="3" autoresize :maxrows="10" class="w-full" :aria-label="t('主持策略')"
        :placeholder="t('默认沿用系统提示词中的“主持人”设置；可在此输入本房间的要求')"
        @update:model-value="draft = $event" @focus="focused = true" @blur="commit" />
      <div class="host-strategy-save">
        <template v-if="naming">
          <UInput v-model="preset_name" size="xs" :maxlength="MAX_NAME" autofocus class="host-strategy-name" :aria-label="t('个人策略名称')" :placeholder="t('个人策略名称，同名覆盖')"
            @keydown.enter.prevent="save_preset" @keydown.esc.prevent="naming = false" />
          <UButton :label="t('保存')" size="xs" color="neutral" variant="soft" @click="save_preset" />
          <UButton :label="t('取消')" size="xs" color="neutral" variant="ghost" @click="naming = false" />
        </template>
        <UButton v-else icon="i-lucide-bookmark-plus" :label="t('存为个人策略')" size="xs" color="neutral" variant="ghost"
          :disabled="!can_save || !normalized(draft)" :title="can_save ? t('存到这台电脑，之后在任何房间点一下就能用') : t('连接本机服务后可保存')" @click="start_naming" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.host-strategy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.host-strategy.is-loose { gap: 6px; }
.host-strategy-row { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 28px; }
/* One line that scrolls sideways, so more strategies never push what is below down. */
.host-strategy-chips { display: flex; flex: 1; flex-wrap: nowrap; align-items: center; gap: 6px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.host-strategy-chips::-webkit-scrollbar { display: none; }
.host-strategy-chip { flex-shrink: 0; min-height: 26px; padding: 2px 11px; border: 1px solid var(--ui-border); border-radius: 999px; color: var(--ui-text-toned); font-size: 12px; white-space: nowrap; }
.host-strategy-chip:hover:not(:disabled) { border-color: var(--ui-border-accented); }
.host-strategy-chip:disabled { opacity: .55; cursor: default; }
.host-strategy-chip.is-selected { border-color: color-mix(in srgb, var(--channel-accent) 55%, transparent); background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); }
.host-strategy-chip.has-remove { padding-right: 24px; }
.host-strategy-divider { flex-shrink: 0; width: 1px; height: 16px; background: var(--ui-border); }
.host-strategy-personal { position: relative; flex-shrink: 0; display: inline-flex; }
/* Sits inside its chip's padding, so showing it does not move the other chips. */
.host-strategy-remove { position: absolute; top: 50%; right: 5px; display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: var(--ui-text-dimmed); transform: translateY(-50%); }
.host-strategy-remove:hover { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.host-strategy-remove [class*="icon"] { width: 11px; height: 11px; }
.host-strategy-edit { flex-shrink: 0; }
/* Always exactly one line: switching chips or editing never changes the height. */
.host-strategy-note { margin: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 20px; height: 20px; white-space: nowrap; text-overflow: ellipsis; }
.host-strategy-note.is-custom { color: light-dark(#9a6700, #e0b44a); }
.host-strategy-editor { display: flex; flex-direction: column; gap: 6px; max-width: 560px; }
.host-strategy-save { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.host-strategy-name { width: 220px; max-width: 100%; }
</style>
