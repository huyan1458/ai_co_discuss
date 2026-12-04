<script setup>
import { format_datetime } from "./timezone.js";
/**
 * The settings' "Notifications" section, kept by the local service: Weixin (bound by QR code) and the bot channels
 * listed by `launch notify` (`BotChannelSettings`). A goal or question waiting for the owner's
 * input reaches it after three minutes, and a reply there is posted back to that room as the owner. The login token stays
 * on this computer; the page only sees the binding state and the QR content to draw.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { renderSVG } from "uqr";
import { create_latest_guard } from "./latest-guard.js";
import { t } from './i18n.js';
import { weixin_failure_text } from './weixin-failure.js';
import BotChannelSettings from './BotChannelSettings.vue';

import ConfirmDialog from "./ConfirmDialog.vue";

const { bridge } = inject("discussion");
const confirm_setup = ref(false);
async function ask_setup() {
  if (!await bridge.ensure_steward_configured()) return;
  confirm_setup.value = true;
}
const status = ref(null), unavailable = ref(""), busy = ref(""), open = ref(false);
// The QR code being scanned, drawn here from the content the service returned.
const qr = ref("");
let polling = false;

// Every channel in the owner's order, as `launch notify` lists them; an older local service lists none.
const channels = ref([]);
const channel_reads = create_latest_guard();
let arranging = Promise.resolve(), order_version = 0, saved_order = [];
const summary = computed(() => {
  if (unavailable.value) return t('需连接本机服务');
  if (!status.value) return t('读取中…');
  const primary = channels.value.find(item => item.primary);
  const ready = channels.value.filter(item => item.enabled && item.ready).length;
  if (!primary) return status.value.context_ready ? t('微信 · 已绑定') : t('未连接渠道');
  return ready ? t('主要：{value1} · {value2} 个可用', { value1: primary.label, value2: ready }) : t('未连接渠道');
});

async function run(action) {
  return bridge.local_request("weixin", { action });
}

onMounted(async () => {
  try { status.value = await run("status"); }
  catch (error) { unavailable.value = error.message; return; }
  const ticket = channel_reads.next();
  try {
    const result = await bridge.local_request("notify", {});
    if (channel_reads.is_current(ticket)) saved_order = channels.value = result.channels || [];
  } catch { /* An existing channel list stays usable. */ }
});

function update_bot(next) {
  channels.value = channels.value.map(item => item.id === next.id ? next : item);
}

/** Show the new order and choice at once, save it, and put the previous one back if saving fails. */
function apply_order(order) {
  const current = new Map(channels.value.map(item => [item.id, item]));
  channels.value = order.map(item => ({
    ...(current.get(item.id) || item), enabled: item.enabled, primary: item.primary,
  }));
}
function arrange(next) {
  channel_reads.invalidate();
  const version = ++order_version;
  const enabled = next.filter(item => item.enabled);
  apply_order(next.map(item => ({ ...item, primary: item === enabled[0] })));
  const payload = { action: "arrange", order: next.map(item => item.id), enabled: enabled.map(item => item.id) };
  arranging = arranging.then(async () => {
    try {
      const result = await bridge.local_request("notify", payload);
      saved_order = result.channels;
      if (version === order_version) apply_order(saved_order);
    } catch (error) {
      if (version === order_version) {
        apply_order(saved_order);
        bridge.notify("error", error.message);
      }
    }
  });
}

function move(index, step) {
  const to = index + step;
  if (to < 0 || to >= channels.value.length) return;
  const next = [...channels.value];
  next.splice(to, 0, ...next.splice(index, 1));
  arrange(next);
}

// One channel's details open below its own line, one at a time (#16271); the list itself stays one line per channel.
const expanded = ref("");
const state_text = (item) => item.ready ? t('可发送') : item.bound ? t('未就绪') : t('未配置');
// An older local service lists no channels; Weixin then still gets its line.
const listed = computed(() => channels.value.length ? channels.value
  : [{ id: "weixin", label: t('微信'), enabled: true, ready: Boolean(status.value?.context_ready), bound: Boolean(status.value?.bound) }]);

// Dragging a line by its handle reorders the channels, as the account panel does; letting go saves the order.
const dragging = ref(""), draft = ref(null);
const shown = computed(() => draft.value || listed.value);
function start_drag(item, event) {
  event.currentTarget.setPointerCapture?.(event.pointerId);
  dragging.value = item.id;
  draft.value = [...channels.value];
}
function move_drag(event) {
  if (!dragging.value) return;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-notify-channel]")?.dataset.notifyChannel;
  if (!target || target === dragging.value) return;
  const order = [...draft.value], from = order.findIndex((item) => item.id === dragging.value), to = order.findIndex((item) => item.id === target);
  order.splice(to, 0, ...order.splice(from, 1));
  draft.value = order;
}
function finish_drag(cancelled = false) {
  if (!dragging.value) return;
  const order = draft.value;
  dragging.value = "";
  draft.value = null;
  if (!cancelled && order && order.some((item, index) => item.id !== channels.value[index]?.id)) arrange(order);
}

function toggle(index, enabled) {
  arrange(channels.value.map((item, position) => position === index ? { ...item, enabled } : item));
}
onBeforeUnmount(() => { polling = false; });

/** Show a QR code and wait for the scan, a bounded poll at a time, until it is confirmed, expires or the panel closes. */
async function bind() {
  busy.value = "bind";
  try {
    const login = await run("login");
    qr.value = renderSVG(login.qr_content, { border: 1 });
    polling = true;
    while (polling) {
      const result = await run("complete");
      if (result.status === "connected") { status.value = result; bridge.notify("info", t('微信已绑定；请在微信里给机器人发一条消息，之后就能收到通知')); break; }
      if (result.status !== "waiting") { bridge.notify("warning", result.status === "expired" ? t('二维码已过期，请重新绑定') : t('微信未完成绑定（{value1}）', { value1: result.status })); break; }
    }
  } catch (error) { bridge.notify("error", error.message); }
  finally { polling = false; qr.value = ""; busy.value = ""; }
}

async function act(action, message) {
  busy.value = action;
  try { status.value = await run(action); if (message) bridge.notify("info", message); }
  catch (error) { bridge.notify("error", error.message); }
  finally { busy.value = ""; }
}
</script>

<template>
  <section class="channel-reading-setting">
    <UCollapsible v-model:open="open">
      <button type="button" class="weixin-header" :aria-expanded="open">
        <h3>{{ t('通知') }}</h3><small>{{ t('有事等你处理时提醒你') }}</small><span :class="{ 'is-ready': channels.some(item => item.enabled && item.ready) || (!channels.length && status?.context_ready) }"><template v-if="status || unavailable">{{ summary }}</template><template v-else><span class="sr-only">{{ summary }}</span><USkeleton class="inline-block h-3 w-16 align-middle" aria-hidden="true" /></template></span><UIcon :name="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
      </button>
      <template #content>
        <div class="weixin-settings">
          <div class="notify-intro">
            <p class="fine-print">{{ t('按顺序用第一个可用渠道提醒，拖动排序。') }}</p>
            <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-sparkles" :label="t('让 MOSS 配置')" @click="ask_setup" />
          </div>
          <p v-if="unavailable" class="fine-print">{{ t('通知由这台电脑的本机服务收发，需要连接本机服务或已配对电脑：{value1}', { value1: unavailable }) }}</p>
          <ol v-else class="notify-order" :aria-label="t('通知渠道顺序')" @pointermove="move_drag" @pointerup="finish_drag()" @pointercancel="finish_drag(true)">
            <li v-for="(item, index) in shown" :key="item.id" :data-notify-channel="item.id" :class="{ 'is-dragging': dragging === item.id }">
              <div class="notify-line">
                <button v-if="channels.length > 1" type="button" class="notify-handle" :aria-label="t('{value1}，第 {value2} 位；拖动或用上下方向键调整顺序', { value1: item.label, value2: index + 1 })"
                  @pointerdown.prevent="start_drag(item, $event)" @keydown.up.prevent="move(index, -1)" @keydown.down.prevent="move(index, 1)"><UIcon name="i-lucide-grip-vertical" /></button>
                <UCheckbox v-if="channels.length" :model-value="item.enabled" :aria-label="t('启用 {value1}', { value1: item.label })" @update:model-value="toggle(index, $event)" />
                <button type="button" class="notify-name" :aria-expanded="expanded === item.id" @click="expanded = expanded === item.id ? '' : item.id">
                  <span>{{ item.label }}</span><small v-if="item.primary" class="notify-primary">{{ t('主要') }}</small>
                  <small class="notify-state" :class="{ 'is-ready': item.ready }">{{ state_text(item) }}</small>
                  <UIcon :name="expanded === item.id ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                </button>
              </div>
              <div v-if="expanded === item.id" class="notify-detail">
                <template v-if="item.id === 'weixin'">
                  <template v-if="status">
                    <p class="fine-print">{{ t('用个人微信扫码绑定。直接回复通知即作为你的发言发回该房间，引用某条通知回复则发回那条通知的房间；回复问题通知的选项编号即直接作答，其他文字交给主持人代为选择。只转发文字，登录凭据只存这台电脑。') }}</p>
                    <template v-if="qr">
                      <!-- eslint-disable-next-line vue/no-v-html -- an SVG this page rendered from the service's QR content -->
                      <div class="weixin-qr" :aria-label="t('微信绑定二维码')" v-html="qr" />
                      <p class="fine-print">{{ t('用微信扫码并在手机上确认。') }}</p>
                    </template>
                    <p v-else-if="status.bound && !status.context_ready" class="fine-print weixin-warning">{{ t('请先在微信里给机器人发一条任意消息：微信要求先收到你的消息，才能给你发通知。') }}</p>
                    <p v-if="status.last_failure" class="fine-print weixin-warning">{{ status.last_failure.at ? t('{value1} 发送失败：{value2}', { value1: format_datetime(status.last_failure.at), value2: weixin_failure_text(status.last_failure) }) : t('上次失败：{value1}', { value1: weixin_failure_text(status.last_failure) }) }}</p>
                    <div class="weixin-actions">
                      <UButton v-if="!status.bound" :label="t('扫码绑定')" icon="i-lucide-qr-code" size="xs" :loading="busy === 'bind'" :disabled="Boolean(busy)" @click="bind" />
                      <template v-else>
                        <UButton :label="t('发送测试')" icon="i-lucide-send" size="xs" color="neutral" variant="outline" :loading="busy === 'test'" :disabled="Boolean(busy)" @click="act('test', t('测试通知已发出'))" />
                        <UButton :label="t('刷新状态')" icon="i-lucide-refresh-cw" size="xs" color="neutral" variant="ghost" :loading="busy === 'status'" :disabled="Boolean(busy)" @click="act('status')" />
                        <UButton :label="t('解除绑定')" size="xs" color="neutral" variant="ghost" :loading="busy === 'unbind'" :disabled="Boolean(busy)" @click="act('unbind', t('已解除微信绑定'))" />
                      </template>
                    </div>
                  </template>
                  <div v-else class="grid gap-1" :aria-label="t('读取中…')" aria-busy="true">
                    <div class="grid gap-1" aria-hidden="true">
                      <USkeleton class="h-3 w-full" />
                      <USkeleton class="h-3 w-2/3" />
                    </div>
                    <div class="weixin-actions" aria-hidden="true"><USkeleton class="h-6 w-20" /></div>
                  </div>
                </template>
                <BotChannelSettings v-else :channel="item" :bridge="bridge" embedded @update="update_bot" />
              </div>
            </li>
          </ol>
        </div>
      </template>
    </UCollapsible>
    <ConfirmDialog v-model:open="confirm_setup" :title="t('配置通知渠道')"
      :description="t('MOSS 将引导你配置通知，并可能更改本机的通知设置。')"
      @confirm="bridge.request_steward('notify-setup', {}, { confirmed: true })" />
  </section>
</template>

<style scoped>
.weixin-header { display: flex; width: 100%; align-items: baseline; gap: 8px; padding: 0; border: 0; background: none; color: inherit; cursor: pointer; text-align: left; }
.weixin-header h3 { flex-shrink: 0; margin: 0; white-space: nowrap; }
.weixin-header small { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.weixin-header span { min-width: 0; margin-left: auto; overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.weixin-header span.is-ready { color: var(--ui-success); }
.weixin-header > :last-child { align-self: center; color: var(--ui-text-dimmed); }
.weixin-header:lang(en) { display: grid; grid-template-columns: max-content minmax(0, 1fr) auto; align-content: center; row-gap: 2px; }
.weixin-header:lang(en) > small { white-space: normal; }
.weixin-header:lang(en) > span:not(:last-child) { grid-area: 2 / 1 / 3 / 3; margin-left: 0; }
.weixin-header:lang(en) > :last-child { grid-area: 1 / 3 / 3 / 4; }
@media (max-width: 480px) { .weixin-header small { display: none; } }
.weixin-settings { display: grid; gap: 10px; padding-top: 10px; }
.weixin-settings .fine-print { margin: 0; }
.weixin-warning { color: var(--ui-warning); }
.weixin-qr { width: 180px; padding: 8px; border-radius: 8px; background: #fff; }
.weixin-qr :deep(svg) { display: block; width: 100%; height: auto; }
.weixin-actions { display: flex; flex-wrap: wrap; gap: 8px; }
/* One line per channel (#16271): handle, switch, name with its state at the right end; details open under the line. */
.notify-intro { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.notify-intro .fine-print { flex: 1 1 260px; }
.notify-order { display: grid; margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--ui-border); }
.notify-order > li { border-bottom: 1px solid var(--ui-border); }
.notify-order > li.is-dragging { background: var(--ui-bg-elevated); }
.notify-line { display: flex; align-items: center; gap: 6px; min-height: 32px; }
.notify-handle { display: inline-grid; place-items: center; width: 18px; height: 24px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); cursor: grab; touch-action: none; }
.notify-handle:hover, .notify-handle:focus-visible { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.notify-name { display: flex; flex: 1; min-width: 0; align-items: center; gap: 6px; padding: 4px 0; border: 0; background: none; color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.notify-primary { padding: 0 5px; border-radius: 4px; background: color-mix(in srgb, var(--ui-primary) 14%, transparent); color: var(--ui-primary); font-size: 11px; }
.notify-state { margin-left: auto; color: var(--ui-text-dimmed); font-size: 12px; }
.notify-state.is-ready { color: var(--ui-success); }
.notify-name > .iconify { width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.notify-detail { display: grid; gap: 8px; padding: 2px 0 10px 50px; }
@media (pointer: coarse) { .notify-handle { width: 32px; height: 32px; } .notify-detail { padding-left: 8px; } }
</style>
