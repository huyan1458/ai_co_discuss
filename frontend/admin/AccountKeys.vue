<script setup>
/**
 * API keys of one account. For a hosted account's instance, keys added here are marked as provided by the computer owner:
 * the account's API cards use them without showing them and cannot replace them; keys the account entered itself are
 * listed too. `account` is "" for the owner, whose own keys these are.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { call, provider_icon, provider_of } from "./api.js";
import { t } from '../i18n.js';
import { format_datetime } from '../timezone.js';

const props = defineProps({ account: { type: String, required: true } });
const emit = defineEmits(["changed"]);
const { state, notify, refreshed, choose: choose_page } = inject("panel");
const keys = ref([]), adding = ref(false), saving = ref(false), removing = ref(null);
const detail = ref(null), editing = ref(null), deleting = ref(false);
const details = ref({});
const presets = computed(() => Object.entries(state.value.providers || {}).filter(([key]) => key !== "OpenAI").map(([key, provider]) => ({ key, ...provider })));
const form = ref({ preset: "", base_url: "", api_key: "" });
const base = computed(() => (props.account ? `accounts/${props.account}/keys` : "owner/keys"));
// A key of a known model API stays with the model APIs even when a speech service uses it too (OpenAI).
const model_api = (key) => !key.speech || provider_of(state.value.providers, key.base_url).key !== "Custom";
const groups = computed(() => [{ title: t('模型 API（API 成员调用）'), keys: keys.value.filter(model_api) }, { title: t('语音服务（朗读与语音输入）'), keys: keys.value.filter((key) => !model_api(key)) }]);
/** A key's name: the preset's or speech service's, else the address's host without "api." (e.g. typesafe.ai). */
function name(key) {
  if (key.speech && !model_api(key)) return key.speech.label;
  const preset = provider_of(state.value.providers, key.base_url);
  if (preset.key !== "Custom") return preset.label;
  try { return new URL(key.base_url).hostname.replace(/^api\./, ""); } catch { return key.base_url; }
}

async function load() {
  const path = base.value;
  try { const result = await call(path); if (path === base.value) keys.value = result; }
  catch (failure) { notify("error", failure.message); }
}
onMounted(load);
watch(refreshed, load);
watch(() => props.account, () => {
  keys.value = []; details.value = {};
  detail.value = editing.value = removing.value = null;
  load();
});

function start() {
  const first = presets.value[0];
  form.value = { preset: first?.key || "Custom", base_url: first?.base_url || "", api_key: "" };
  adding.value = true;
}
function choose(preset) { form.value.preset = preset.key; form.value.base_url = preset.base_url || ""; }

async function save() {
  saving.value = true;
  try {
    await call(base.value, { base_url: form.value.base_url.trim(), api_key: form.value.api_key });
    notify("info", t('API 密钥已保存'));
    adding.value = false;
    await load(); emit("changed");
  } catch (failure) { notify("error", failure.message); }
  finally { saving.value = false; }
}

async function remove() {
  const key = removing.value;
  if (!key || !details.value[key.ref] || deleting.value) return;
  deleting.value = true;
  try {
    await call(`${base.value}/remove`, { ref: key.ref });
    if (removing.value === key) removing.value = null;
    notify("info", t('已删除')); await load(); emit("changed");
  }
  catch (failure) { notify("error", failure.message); }
  finally { deleting.value = false; }
}
async function inspect(key, target) {
  target.value = key;
  const path = base.value;
  try {
    const result = await call(`${path}/${key.ref}`);
    if (path === base.value) details.value[key.ref] = result;
  } catch (failure) { notify("error", failure.message); }
}
function show(key) { return inspect(key, detail); }
function confirm_remove(key) {
  delete details.value[key.ref];
  return inspect(key, removing);
}
function edit(key) { editing.value = { ref: key.ref, original: key.base_url, base_url: key.base_url, api_key: "" }; }
async function save_edit() {
  const draft = editing.value;
  if (!draft || saving.value) return;
  saving.value = true;
  try {
    await call(`${base.value}/edit`, { ref: draft.ref, base_url: draft.base_url.trim(), api_key: draft.api_key.trim() || undefined });
    delete details.value[draft.ref];
    editing.value = null;
    notify("info", t('API 密钥已保存')); await load(); emit("changed");
  } catch (failure) { notify("error", failure.message); }
  finally { saving.value = false; }
}
const deleting_key = computed(() => details.value[removing.value?.ref]);
const viewed = computed(() => details.value[detail.value?.ref] || detail.value);
</script>

<template>
  <div class="keys">
    <div class="keys-head">
      <span>{{ t('API 密钥') }} <small>{{ t('供 API 成员（DeepSeek、Kimi 等）与语音服务调用') }}</small></span>
      <button v-if="!adding" type="button" class="panel-button is-outline is-small" @click="start"><UIcon name="i-lucide-plus" />{{ t('添加密钥') }}</button>
    </div>
    <form v-if="adding" class="keys-form" @submit.prevent="save">
      <div class="panel-chips">
        <button v-for="preset in presets" :key="preset.key" type="button" class="panel-chip" :class="{ 'is-active': form.preset === preset.key }" @click="choose(preset)">
          <img v-if="provider_icon(preset.key)" :src="provider_icon(preset.key)" alt="" />{{ preset.key === 'Custom' ? t('自定义接口') : preset.label }}</button>
      </div>
      <label class="panel-field">{{ t('接口地址') }}<input v-model="form.base_url" class="panel-input" placeholder="https://…" spellcheck="false" /></label>
      <label class="panel-field">{{ t('密钥') }}<input v-model="form.api_key" class="panel-input" type="password" :placeholder="t('粘贴密钥')" autocomplete="off" spellcheck="false" />
        <small v-if="account">{{ t('该账号的网页只显示“管理员提供”，不显示密钥明文，也不能在网页上更换。该账号运行的 AI 仍可从本机密钥文件读取明文。') }}</small></label>
      <div class="panel-form-foot" style="margin-top: 4px">
        <button type="button" class="panel-button is-plain" @click="adding = false">{{ t('取消') }}</button>
        <button type="submit" class="panel-button is-primary" :disabled="!form.base_url.trim() || !form.api_key.trim() || saving">{{ t('保存') }}</button>
      </div>
    </form>
    <p v-else-if="!keys.length" class="keys-empty">{{ t('暂无密钥。不使用 API 成员或云端语音时无需配置。') }}</p>
    <template v-for="group in groups" :key="group.title">
      <div v-if="group.keys.length" class="keys-group">{{ group.title }}</div>
      <div v-for="key in group.keys" :key="key.ref" class="keys-row">
        <img v-if="provider_icon(provider_of(state.providers, key.base_url).key)" :src="provider_icon(provider_of(state.providers, key.base_url).key)" alt="" />
        <UIcon v-else :name="key.speech ? 'i-lucide-audio-lines' : 'i-lucide-key-round'" class="keys-icon" />
        <div class="keys-text">
          <strong>{{ name(key) }}
            <!-- An S3 key only ever serves the cloud space, so its kind replaces the generic object storage tag. -->
            <span v-if="key.provider === 's3'" class="panel-tag is-gray">{{ t('兼容 S3 的存储') }}</span>
            <span v-else-if="key.object_storage" class="panel-tag is-gray">{{ t('对象存储') }}</span>
            <span v-for="use in key.speech?.uses || []" :key="use" class="panel-tag is-gray">{{ use }}</span>
            <span v-if="key.speech?.local" class="panel-tag is-gray">{{ t('访问令牌') }}</span>
            <span v-if="account" class="panel-tag" :class="key.managed ? 'is-blue' : 'is-gray'">{{ key.managed ? t('管理员提供') : t('账号自行填写') }}</span></strong>
          <small>{{ t('{value1} · 尾号 ••••{value2}', { value1: key.base_url, value2: key.tail }) }}</small>
        </div>
        <button type="button" class="panel-icon-button" :title="t('密钥详情')" :aria-label="t('密钥详情')" @click="show(key)"><UIcon name="i-lucide-info" /></button>
        <button v-if="key.provider === 's3'" type="button" class="panel-icon-button" :title="t('前往存储')" :aria-label="t('前往存储')" @click="choose_page('storage')"><UIcon name="i-lucide-hard-drive" /></button>
        <button v-else type="button" class="panel-icon-button" :title="t('修改密钥')" :aria-label="t('修改密钥')" @click="edit(key)"><UIcon name="i-lucide-pencil" /></button>
        <button type="button" class="panel-icon-button" :title="t('删除')" :aria-label="t('删除密钥')" @click="confirm_remove(key)"><UIcon name="i-lucide-trash-2" /></button>
      </div>
    </template>
  </div>

  <UModal :open="Boolean(detail)" :title="t('密钥详情')" @update:open="(open) => !open && (detail = null)">
    <template #body>
      <dl v-if="viewed" class="key-details">
        <dt>{{ t('接口地址') }}</dt><dd>{{ viewed.base_url }}</dd>
        <dt>{{ t('类型') }}</dt><dd>{{ viewed.provider === 's3' ? t('兼容 S3 的存储') : viewed.speech && !model_api(viewed) ? viewed.speech.label : t('API 密钥') }}</dd>
        <dt>{{ t('用途') }}</dt><dd>{{ [viewed.object_storage && t('对象存储'), ...(viewed.speech?.uses || []), (viewed.members?.length || (!viewed.object_storage && model_api(viewed))) && t('API 成员')].filter(Boolean).join(' · ') }}</dd>
        <dt>{{ t('提供者') }}</dt><dd>{{ !account || viewed.managed ? t('管理员提供') : t('账号自行填写') }}</dd>
        <dt>{{ t('最近修改') }}</dt><dd>{{ format_datetime(viewed.time) }}</dd>
        <dt>{{ t('密钥尾号') }}</dt><dd>••••{{ viewed.tail }}</dd>
      </dl>
    </template>
  </UModal>
  <UModal :open="Boolean(editing)" :title="t('修改密钥')" @update:open="(open) => !open && !saving && (editing = null)">
    <template #body>
      <form v-if="editing" class="keys-form" @submit.prevent="save_edit">
        <label class="panel-field">{{ t('接口地址') }}<input v-model="editing.base_url" class="panel-input" spellcheck="false" /></label>
        <label class="panel-field">{{ t('密钥') }}<input v-model="editing.api_key" class="panel-input" type="password" :placeholder="t('留空则保留现有密钥')" autocomplete="off" spellcheck="false" /></label>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" :disabled="saving" @click="editing = null">{{ t('取消') }}</button>
          <button type="submit" class="panel-button is-primary" :disabled="saving || !editing.base_url.trim() || (editing.base_url.trim() === editing.original && !editing.api_key.trim())">{{ t('保存') }}</button>
        </div>
      </form>
    </template>
  </UModal>
  <UModal :open="Boolean(removing)" :title="t('删除 API 密钥')" @update:open="(open) => !open && !deleting && (removing = null)">
    <template #body>
      <p>{{ t('删除后，仍引用此密钥的服务将无法使用。') }}</p>
      <ul v-if="deleting_key" class="key-uses">
        <li v-for="(member, index) in deleting_key.members" :key="index">{{ member.name }}<template v-if="member.room"> · {{ member.room }}</template></li>
        <li v-if="deleting_key.object_storage">{{ t('云空间（对象存储）') }}</li>
        <li v-if="deleting_key.speech_configured">{{ t('语音服务') }}</li>
        <li v-if="deleting_key.other_uses">{{ t('其他服务或预设') }}</li>
      </ul>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" :disabled="deleting" @click="removing = null">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" style="background: #dc2626" :disabled="!deleting_key || deleting" @click="remove">{{ t('删除') }}</button>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.keys { display: flex; flex-direction: column; gap: 4px; }
.keys-head { display: flex; align-items: center; justify-content: space-between; color: var(--panel-muted); font-size: 13px; font-weight: 500; }
.keys-head small { margin-left: 6px; color: var(--panel-faint); font-weight: 400; }
.keys-form { display: flex; flex-direction: column; gap: 14px; padding: 14px 0 4px; border-top: 1px solid var(--panel-line); }
.keys-empty { margin: 0; padding: 12px 4px; border-top: 1px solid var(--panel-line); color: var(--panel-faint); font-size: 13px; }
.keys-group { padding: 12px 4px 4px; border-top: 1px solid var(--panel-line); color: var(--panel-faint); font-size: 12px; }
.keys-group + .keys-row { border-top: 0; }
.keys-row { display: flex; align-items: center; gap: 12px; padding: 12px 4px; border-top: 1px solid var(--panel-line); }
.keys-row img, .keys-icon { width: 22px; height: 22px; flex-shrink: 0; }
.keys-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.keys-text strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.keys-text small { overflow: hidden; color: var(--panel-faint); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.key-details { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; }
.key-details dt { color: var(--panel-muted); }
.key-details dd { overflow-wrap: anywhere; }
.key-uses { margin-top: 8px; list-style: disc inside; overflow-wrap: anywhere; }
</style>
