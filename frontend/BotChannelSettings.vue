<script setup>
import { format_datetime } from "./timezone.js";
/**
 * One bot notification channel (Telegram, Discord, QQ, Feishu…) in the settings' Notifications section: enter the
 * credentials it declares, send the one-time bind code to the bot from the owner's own account, then test or unbind.
 * Credentials go to the local service only; the page never reads them back.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { create_latest_guard } from "./latest-guard.js";
import { t } from './i18n.js';

const BIND_POLL_MS = 3_000;
// `embedded`: shown under the channel's own line in the list, which already names it and its state (#16271).
const props = defineProps({ channel: { type: Object, required: true }, bridge: { type: Object, required: true }, embedded: Boolean });
const emit = defineEmits(["update"]);
const values = ref({}), busy = ref("");
// An unconfigured channel stays one line until the owner opens its form. How to get the credentials is MOSS's job
// (#16309): the page only takes what the channel needs.
const expanded = ref(props.embedded);
const show_form = computed(() => !props.channel.bound || (waiting_bind.value && !props.channel.bind_code));
let timer = null, reading = null;
const status_guard = create_latest_guard();

const waiting_bind = computed(() => props.channel.bound && !props.channel.owner_bound);
const state_text = computed(() => props.channel.ready ? t('已绑定') : waiting_bind.value ? t('等你发送绑定码') : t('未配置'));

async function run(action, extra = {}) {
  return props.bridge.local_request("notify", { channel: props.channel.id, action, ...extra });
}

async function copy_code() {
  try { await navigator.clipboard.writeText(props.channel.bind_code); props.bridge.notify("info", t('绑定码已复制')); }
  catch { props.bridge.notify("warning", t('无法访问剪贴板，请手动输入绑定码')); }
}

async function act(action, message, extra) {
  busy.value = action;
  status_guard.invalidate();
  const channel = props.channel.id;
  const submitted = { ...values.value };
  try {
    const status = await run(action, extra);
    if (props.channel.id !== channel) return;
    emit("update", { ...props.channel, ...status });
    if (action === "configure" && Object.values(values.value).length === Object.values(submitted).length && Object.keys(values.value).every(key => values.value[key] === submitted[key])) values.value = {};
    if (message) props.bridge.notify("info", message);
  } catch (error) { props.bridge.notify("error", error.message); }
  finally { busy.value = ""; }
}

// While the bind code waits to be sent, read the state now and then so the binding shows without a manual refresh.
async function refresh_binding() {
  if (busy.value || reading) return;
  const ticket = status_guard.next();
  reading = ticket;
  try {
    const status = await run("status");
    if (status_guard.is_current(ticket)) emit("update", { ...props.channel, ...status });
  } catch { /* The next tick retries. */ }
  finally { if (reading === ticket) reading = null; }
}
watch([waiting_bind, () => props.channel.id, () => props.channel.bind_code], ([waiting]) => {
  status_guard.invalidate();
  reading = null;
  clearInterval(timer);
  timer = waiting ? setInterval(refresh_binding, BIND_POLL_MS) : null;
}, { immediate: true, flush: "sync" });
onBeforeUnmount(() => { clearInterval(timer); status_guard.invalidate_all(); });
</script>

<template>
  <div class="bot-channel">
    <h4 v-if="!embedded" class="bot-channel-title">{{ channel.label }}<small :class="{ 'is-ready': channel.ready }">{{ state_text }}</small>
      <UButton v-if="!channel.bound" :label="expanded ? t('收起') : t('开始设置')" size="xs" color="neutral" variant="ghost" class="bot-channel-toggle" :aria-expanded="expanded" @click="expanded = !expanded" />
    </h4>
    <form v-if="show_form && (expanded || channel.bound)" class="bot-channel-form" @submit.prevent="act('configure', '', { values })">
      <p v-if="waiting_bind" class="fine-print weixin-warning">{{ t('绑定码已过期，请重新填写凭据以生成新的绑定码。') }}</p>
      <UInput v-for="field in channel.fields" :key="field.key" v-model="values[field.key]" :type="field.secret ? 'password' : 'text'"
        :placeholder="field.label" :aria-label="field.label" size="sm" autocomplete="off" />
      <div class="weixin-actions">
        <UButton type="submit" :label="t('保存并验证')" size="sm" :loading="busy === 'configure'"
          :disabled="Boolean(busy) || channel.fields.some(field => !field.optional && !String(values[field.key] || '').trim())" />
      </div>
      <p class="fine-print bot-channel-ai">{{ t('如需帮助，请在本页选择“让 MOSS 配置”，然后告诉它你想接入 {value1}。', { value1: channel.label }) }}</p>
    </form>
    <template v-else-if="waiting_bind">
      <div class="bot-channel-bind">
        <p class="bot-channel-code">{{ channel.bind_code }}</p>
        <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="ghost" :aria-label="t('复制绑定码')" @click="copy_code" />
      </div>
      <p class="fine-print">{{ channel.bind_hint || t('在私聊里给机器人发送这组绑定码，10 分钟内有效。') }}</p>
    </template>
    <p v-if="channel.last_failure" class="fine-print weixin-warning">{{ t('{value1} 发送失败：{value2}', { value1: format_datetime(channel.last_failure.at), value2: channel.last_failure.message }) }}</p>
    <div v-if="channel.bound" class="weixin-actions">
      <UButton v-if="channel.ready" :label="t('发送测试')" icon="i-lucide-send" size="xs" color="neutral" variant="outline" :loading="busy === 'test'" :disabled="Boolean(busy)" @click="act('test', t('测试通知已发出'))" />
      <UButton :label="t('解除绑定')" size="xs" color="neutral" variant="ghost" :loading="busy === 'unbind'" :disabled="Boolean(busy)" @click="act('unbind', t('已解除绑定'))" />
    </div>
  </div>
</template>

<style scoped>
.bot-channel { display: grid; gap: 8px; }
.bot-channel-title { display: flex; align-items: center; gap: 8px; margin: 4px 0 0; font-size: 13px; font-weight: 600; }
.bot-channel-title small { color: var(--ui-text-dimmed); font-size: 12px; font-weight: 400; }
.bot-channel-title small.is-ready { color: var(--ui-success); }
.bot-channel-toggle { margin-left: auto; }
.bot-channel-form { display: grid; gap: 8px; }
.bot-channel-ai { color: var(--ui-text-dimmed); }
.bot-channel-bind { display: flex; align-items: center; gap: 6px; }
.bot-channel-code { margin: 0; font-family: var(--font-mono, monospace); font-size: 20px; letter-spacing: 2px; }
.weixin-warning { color: var(--ui-warning); }
.weixin-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.fine-print { margin: 0; }
</style>
