<script setup>
/**
 * 成员 tab of the experience page: what every member this computer wakes reads (所有成员), and what each platform's
 * members read, the host on that platform included. Each is one whole text kept in launch-settings.json
 * `system_prompts` (formerly 设置 → 系统提示词); clearing it is how it is turned off. Platforms nobody wrote for stay
 * out of the list until chosen from 添加.
 */
import { computed, inject, nextTick, ref } from "vue";
import { API_PROVIDERS } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { prompts, save_member_prompt } from "./system-prompts-store.js";

const props = defineProps({ focus: String, add: String, headTarget: String });
const emit = defineEmits(["focused"]);
const { bridge } = inject("discussion");
const PROGRAM = "program", MAX_LENGTH = 4000, FOLDED_LINES = 4;
const editing = ref(""), draft = ref(""), expanded = ref({}), pending = ref({});

const platform_label = name => name === "Custom" ? t("自定义 API") : bridge.platform_identity(name)?.label || name;
const label_of = key => key === PROGRAM ? t("所有成员") : platform_label(key);
const text_of = key => (key === PROGRAM ? prompts.value?.program : prompts.value?.platforms?.[key]) || "";
// Written groups, plus the one being added so its editor has a place.
const groups = computed(() => [PROGRAM, ...Object.keys(API_PROVIDERS)].filter(key => text_of(key) || editing.value === key));
// 添加 offers 所有成员 and the platforms set up on this computer that have nothing written yet.
const addable = computed(() => [PROGRAM, ...Object.keys(API_PROVIDERS).filter(name => bridge.platform_configured(name))]
  .filter(key => !text_of(key) && editing.value !== key));
const add_items = computed(() => [addable.value.map(key => ({ label: label_of(key), onSelect: () => start(key) }))]);
const folded = key => !expanded.value[key] && (text_of(key).split("\n").length > FOLDED_LINES || text_of(key).length > 240);

async function start(key) {
  editing.value = key;
  draft.value = text_of(key);
  await nextTick();
  document.getElementById("experience-member-" + key)?.scrollIntoView({ block: "center" });
}
async function save(key, text) {
  pending.value[key] = true;
  editing.value = "";
  await save_member_prompt(bridge, key, text.trim());
  delete pending.value[key];
}
function menu(key) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(key) },
    { label: t("清空"), icon: "i-lucide-eraser", color: "error", onSelect: () => save(key, "") }]];
}
// Coming from the preview or another page: show and mark that group.
const highlighted = ref("");
async function focus_group(key) {
  if (!key) return;
  await nextTick();
  document.getElementById("experience-member-" + key)?.scrollIntoView({ block: "center" });
  highlighted.value = key;
  setTimeout(() => { if (highlighted.value === key) highlighted.value = ""; }, 2000);
  emit("focused");
}
if (props.add) start(props.add);
else if (props.focus) focus_group(props.focus);
</script>

<template>
  <section class="experience-section">
    <Teleport defer :to="headTarget || 'body'" :disabled="!headTarget">
      <UDropdownMenu :items="add_items" :disabled="!addable.length" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
        <UButton icon="i-lucide-plus" :label="t('添加')" size="sm" class="channel-primary-button" :disabled="!addable.length" :title="addable.length ? undefined : t('都已添加')" />
      </UDropdownMenu>
    </Teleport>
    <div v-if="!groups.length" class="experience-group experience-empty-card is-first">
      <p>{{ t("还没有给成员的提示。") }}</p>
      <UDropdownMenu :items="add_items" :content="{ align: 'center', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
        <UButton icon="i-lucide-plus" size="sm" variant="soft" :label="t('添加')" />
      </UDropdownMenu>
    </div>
    <template v-for="key in groups" :key="key">
      <h2 class="experience-group-title" :title="key === 'program' ? undefined : t('发给用它的成员，包括主持人')">{{ label_of(key) }}</h2>
      <div :id="'experience-member-' + key" class="experience-group experience-row" :class="{ 'is-highlighted': highlighted === key }" tabindex="-1">
        <form v-if="editing === key" class="experience-editor" @submit.prevent="save(key, draft)">
          <textarea v-model="draft" class="experience-field" rows="5" :maxlength="MAX_LENGTH" :aria-label="label_of(key)" />
          <div class="experience-actions">
            <UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="draft.trim() === text_of(key)" />
            <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="editing = ''" />
          </div>
        </form>
        <template v-else>
          <div class="experience-row-main">
            <p class="experience-text" :class="{ 'is-folded': folded(key) }">{{ text_of(key) }}</p>
            <button v-if="folded(key) || expanded[key]" type="button" class="experience-link" @click="expanded[key] = !expanded[key]">{{ expanded[key] ? t("收起") : t("展开") }}</button>
          </div>
          <div class="experience-row-tools">
            <UDropdownMenu :items="menu(key)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
              <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[key]" :aria-label="t('更多操作')" :title="t('更多操作')" />
            </UDropdownMenu>
          </div>
        </template>
      </div>
    </template>
  </section>
</template>
