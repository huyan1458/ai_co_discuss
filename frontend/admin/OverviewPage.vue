<script setup>
/**
 * This computer: the owner's own service (status, start, restart, stop), with hosting on the accounts' entry and program
 * copy, and at the bottom updates with a report of every step, starting with Windows and the panel's language. Each account's own setup is on "账号".
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import EntryTabs from "./EntryTabs.vue";
import OnlineSiteRow from "./OnlineSiteRow.vue";
import TimezonePicker from "../TimezonePicker.vue";
import LanguagePicker from "../LanguagePicker.vue";
import { t } from '../i18n.js';

const { state, reload, notify, refreshed, updating } = inject("panel");
const service = computed(() => state.value.service || {});
const libreoffice = computed(() => state.value.libreoffice || {});
async function copy_install_command() {
  try { await navigator.clipboard.writeText(libreoffice.value.install_command); notify("info", t('已复制')); }
  catch { notify("error", t('复制失败，请手动选中复制')); }
}
const busy = ref("");
const update = ref(null), checking = ref(false), confirming = ref(false);

// The copy of the programs hosted accounts with their own Windows user run. The panel syncs it on start and on an update;
// the row is here, whichever entry tab is open, only when that left something for the owner to do (user 2026-11-19).
const installing = ref(false);
const runtime = computed(() => state.value.clis || {});
const PARTS = [["claude", "Claude Code"], ["codex", "Codex"], ["agy", "Antigravity"], ["app", t('共议')], ["python", "Python"]];
const runtime_ready = computed(() => PARTS.every(([key]) => runtime.value[key]));
const runtime_stale = computed(() => runtime.value.app && runtime.value.app_version && runtime.value.app_version !== state.value.version);
const runtime_outdated = computed(() => runtime.value.outdated || []);
const runtime_needs_owner = computed(() => state.value.hosting && (!runtime_ready.value || runtime_stale.value || runtime_outdated.value.length > 0));

async function install_runtime() {
  installing.value = true;
  try {
    const result = await call("clis/install", {});
    const problems = [...(result.missing || []).map((item) => t('没有找到 {value1}', { value1: item })), ...(result.warnings || [])];
    notify(problems.length ? "warning" : "info", problems.length ? problems.join("；") : t('程序副本已同步'));
    await reload();
  } catch (failure) { notify("error", failure.message); }
  finally { installing.value = false; }
}

/** Open the owner's site in the default browser; the panel makes the link, which a protected site requires. */
async function open_site() {
  try { await call("service/open", {}); } catch (failure) { notify("error", failure.message); }
}

/** Run one service action and show where it left the service. */
async function run(action, message) {
  busy.value = action;
  try { await call(`service/${action}`, {}); notify("info", message); await reload(); }
  catch (failure) { notify("error", failure.message); await reload(); }
  finally { busy.value = ""; }
}

async function check(force = false) {
  checking.value = true;
  try { update.value = await call(force ? "update/check" : "update"); if (force && !update.value.available) notify("info", t('已是最新版本')); }
  catch (failure) { update.value = { error: failure.message }; }
  finally { checking.value = false; }
}

const UPDATE_POLL_MS = 1500, UPDATE_WAIT_MS = 10 * 60 * 1000;
const report = ref(null);
async function install(version = "") {
  confirming.value = false;
  picking.value = false;
  busy.value = "update";
  // This page shows the report itself and reloads when it is closed, so the panel's own reload onto a new version waits.
  updating.value = true;
  try {
    // The panel goes away while npm installs and comes back on the new version; every step is listed once it is done,
    // and closing the report reloads onto the new page.
    await call("update", version ? { version } : {});
    report.value = await update_done();
  } catch (failure) { updating.value = false; notify("error", failure.message); }
  finally { busy.value = ""; }
}

/** Ask for the update's progress until it is done; the panel does not answer while it restarts. */
async function update_done() {
  for (let waited = 0; waited < UPDATE_WAIT_MS; waited += UPDATE_POLL_MS) {
    await new Promise((done) => setTimeout(done, UPDATE_POLL_MS));
    try { const job = await call("update/progress"); if (job.status === "done") return job; } catch { /* restarting */ }
  }
  throw new Error(t('更新超过 10 分钟没有完成：可运行 codiscuss panel open 重新打开面板查看'));
}
function reload_page() { window.location.reload(); }

// Any published version, an older one included, to go back when the installed one fails (user 2026-12-01).
const picking = ref(false), versions = ref(null), chosen = ref("");
const version_items = computed(() => (versions.value?.versions || []).filter((item) => item !== versions.value.current).map((item) => ({ value: item, label: `v${item}` })));
async function pick_version() {
  picking.value = true;
  try {
    versions.value = await call("update/versions");
    // Preselect the release just before the installed one: the usual way back.
    const older = version_items.value.find((item) => !versions.value.current || newer(versions.value.current, item.value));
    if (!version_items.value.some((item) => item.value === chosen.value)) chosen.value = (older || version_items.value[0])?.value || "";
  } catch (failure) { picking.value = false; notify("error", failure.message); }
}
/** Whether x.y.z a is newer than b. */
function newer(a, b) {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] > right[index];
  return false;
}

async function toggle_autostart() {
  busy.value = "autostart";
  try { const { autostart } = await call("autostart", { on: !state.value.autostart }); notify("info", autostart ? t('登录 Windows 时会自动启动共议') : t('已关闭开机自启')); await reload(); }
  catch (failure) { notify("error", failure.message); }
  finally { busy.value = ""; }
}

// Hosting is switched on here, not by installing it; it cannot be turned off while hosted accounts exist.
const hosting_confirming = ref(false);
const hosting_accounts = computed(() => (state.value.accounts || []).length);
const hosting_locked = computed(() => Boolean(state.value.hosting) && hosting_accounts.value > 0);
const hosting_note = computed(() => {
  if (!state.value.hosting_available) return t('托管服务只支持 Windows');
  if (hosting_locked.value) return t('现有 {value1} 个托管账号，先删除托管账号才能关闭', { value1: hosting_accounts.value });
  return t('开启后可以给别人开托管账号：“账号”页可新建托管账号，概览显示托管账号入口与程序副本');
});

async function toggle_hosting() {
  hosting_confirming.value = false;
  busy.value = "hosting";
  try { const { hosting } = await call("hosting", { on: !state.value.hosting }); notify("info", hosting ? t('托管服务已开启') : t('托管服务已关闭')); await reload(); }
  catch (failure) { notify("error", failure.message); await reload(); }
  finally { busy.value = ""; }
}

onMounted(() => check());
// The header's refresh asks npm again rather than reusing the hourly answer.
watch(refreshed, () => check(true));
</script>

<template>
  <section>
    <h3 class="panel-section-title"><UIcon name="i-lucide-monitor" />{{ t('本机') }}</h3>
    <div class="panel-rows">
      <div class="panel-row service-row">
        <div class="panel-tile"><UIcon name="i-lucide-server" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('共议服务') }} <span class="panel-tag" :class="service.running ? 'is-green' : service.website ? 'is-amber' : 'is-gray'">
              <UIcon :name="service.running ? 'i-lucide-check' : 'i-lucide-minus'" />{{ service.running ? t('运行中') : service.website ? t('讨论服务未就绪') : t('已停止') }}</span></div>
          <span class="panel-sub">{{ service.error || (service.running ? t('本机网站与讨论服务 · 数据目录 {value1}', { value1: service.home }) : t('启动后才能在房间里唤醒本机的 AI 成员')) }}</span>
        </div>
        <div class="panel-side">
          <template v-if="service.website || service.running">
            <button v-if="service.url" type="button" class="panel-button is-outline is-small" @click="open_site"><UIcon name="i-lucide-external-link" />{{ t('打开网站') }}</button>
            <button type="button" class="panel-button is-plain is-small" :disabled="Boolean(busy)" :title="t('进行中的执行会中断，随后在原会话里续跑')" @click="run('restart', t('共议服务已重启'))">
              <UIcon :name="busy === 'restart' ? 'i-lucide-loader' : 'i-lucide-rotate-cw'" :class="{ 'animate-spin': busy === 'restart' }" />{{ t('重启') }}</button>
            <button type="button" class="panel-button is-plain is-small is-danger" :disabled="Boolean(busy)" :title="t('本机网站与讨论服务都会停止')" @click="run('stop', t('共议服务已停止'))">
              <UIcon :name="busy === 'stop' ? 'i-lucide-loader' : 'i-lucide-square'" :class="{ 'animate-spin': busy === 'stop' }" />{{ t('停止') }}</button>
          </template>
          <button v-else type="button" class="panel-button is-primary is-small" :disabled="Boolean(busy)" @click="run('start', t('共议服务已启动'))">
            <UIcon :name="busy === 'start' ? 'i-lucide-loader' : 'i-lucide-play'" :class="{ 'animate-spin': busy === 'start' }" />{{ t('启动') }}</button>
        </div>
      </div>
      <div class="panel-row office-row">
        <div class="panel-tile"><UIcon name="i-lucide-file-text" /></div>
        <div class="panel-main">
          <div class="panel-title">LibreOffice <span class="panel-tag" :class="libreoffice.installed ? 'is-green' : 'is-gray'">{{ libreoffice.installed ? t('已安装') : t('未安装') }}</span></div>
          <span class="panel-sub">{{ libreoffice.path || (state.platform === 'linux' ? t('Debian / Ubuntu 安装命令：{command}', { command: libreoffice.install_command }) : libreoffice.install_command) }}</span>
        </div>
        <div class="panel-side"><button type="button" class="panel-button is-outline is-small" :disabled="!libreoffice.install_command" @click="copy_install_command"><UIcon name="i-lucide-copy" />{{ t('复制安装命令') }}</button></div>
      </div>
      <OnlineSiteRow />
      <div v-if="state.hosting" class="panel-row runtime-row">
        <div class="panel-tile"><UIcon name="i-lucide-hard-drive-download" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('程序副本') }} <span v-if="!runtime.app" class="panel-tag is-gray">{{ t('未安装') }}</span>
            <span v-else-if="runtime_stale" class="panel-tag is-amber">{{ t('v{value1}，落后于本机 v{value2}', { value1: runtime.app_version, value2: state.version }) }}</span>
            <span v-else-if="!runtime_ready" class="panel-tag is-amber">{{ t('缺少 {value1}', { value1: PARTS.filter(([key]) => !runtime[key]).map(([, label]) => label).join("、") }) }}</span>
            <span v-else-if="runtime_outdated.length" class="panel-tag is-amber">{{ t('{value1} 有新版本', { value1: runtime_outdated.join("、") }) }}</span>
            <span v-else class="panel-tag is-green">{{ t('已同步') }}</span></div>
          <span class="panel-sub">{{ t('托管账号从这份副本运行。管理面板启动和更新共议时会自动同步；没有同步上时在这里同步。') }}</span>
        </div>
        <div class="panel-side">
          <button type="button" class="panel-button is-small is-primary" :disabled="installing || !runtime_needs_owner" :title="!runtime_needs_owner ? t('程序副本已同步') : undefined" @click="install_runtime">
            <UIcon :name="installing ? 'i-lucide-loader' : 'i-lucide-refresh-cw'" :class="{ 'animate-spin': installing }" />{{ runtime.app ? t('同步') : t('安装') }}</button>
        </div>
      </div>
    </div>

    <EntryTabs />

    <h3 class="panel-section-title"><UIcon name="i-lucide-settings" />{{ t('设置') }}</h3>
    <div class="panel-rows">
      <div class="panel-row version-row">
        <div class="panel-tile"><UIcon name="i-lucide-package" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('版本 v{value1}', { value1: update?.current || service.version || state.version }) }} <span v-if="update?.available" class="panel-tag is-blue"><UIcon name="i-lucide-sparkles" />{{ t('可更新到 v{value1}', { value1: update.latest }) }}</span>
            <span v-else-if="update?.latest" class="panel-tag is-green"><UIcon name="i-lucide-check" />{{ t('已是最新') }}</span></div>
          <span class="panel-sub version-note" :title="update?.error || undefined">{{ update?.error ? t('检查失败：{value1}', { value1: update.error }) : update?.available ? t('更新会重启本机服务，进行中的执行会中断，随后在原会话里续跑') : checking ? t('正在检查…') : t('自动检查 npm 上发布的版本，每小时最多一次') }}</span>
        </div>
        <div class="panel-side">
          <button v-if="!update?.available" type="button" class="panel-button is-plain is-small" :disabled="checking || Boolean(busy)" @click="check(true)">
            <UIcon name="i-lucide-refresh-cw" :class="{ 'animate-spin': checking }" />{{ t('检查更新') }}</button>
          <button v-else type="button" class="panel-button is-primary is-small" :disabled="Boolean(busy)" @click="confirming = true">
            <UIcon :name="busy === 'update' ? 'i-lucide-loader' : 'i-lucide-download'" :class="{ 'animate-spin': busy === 'update' }" />{{ busy === "update" ? t('正在更新…') : t('更新') }}</button>
          <button type="button" class="panel-button is-plain is-small" :disabled="Boolean(busy)" @click="pick_version">
            <UIcon name="i-lucide-history" />{{ t('其他版本') }}</button>
        </div>
      </div>

      <div v-if="state.platform === 'win32'" class="panel-row">
        <div class="panel-tile"><UIcon name="i-lucide-power" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('登录 Windows 时自动启动') }}</div>
          <span class="panel-sub">{{ state.launcher ? t('在后台启动网站、讨论服务与任务栏图标，不打开浏览器') : t('需要先生成“共议”程序：运行 codiscuss setup 并勾选创建桌面快捷方式') }}</span>
        </div>
        <div class="panel-side">
          <USwitch :model-value="Boolean(state.autostart)" :loading="busy === 'autostart'" :disabled="Boolean(busy) || (!state.launcher && !state.autostart)" :aria-label="t('登录 Windows 时自动启动')" @update:model-value="toggle_autostart" />
        </div>
      </div>

      <div class="panel-row">
        <div class="panel-tile"><UIcon name="i-lucide-users" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('托管服务') }}</div>
          <span class="panel-sub hosting-note" :title="hosting_note">{{ hosting_note }}</span>
        </div>
        <div class="panel-side">
          <USwitch :model-value="Boolean(state.hosting)" :loading="busy === 'hosting'" :disabled="Boolean(busy) || !state.hosting_available || hosting_locked" :aria-label="t('托管服务')" @update:model-value="hosting_confirming = true" />
        </div>
      </div>

      <div class="panel-row">
        <div class="panel-tile"><UIcon name="i-lucide-languages" /></div>
        <div class="panel-main">
          <!-- Bilingual so someone who cannot read the current language still finds it. -->
          <div class="panel-title">语言 · Language</div>
          <span class="panel-sub">{{ t('管理面板的显示语言') }}</span>
        </div>
        <div class="panel-side"><LanguagePicker /></div>
      </div>
      <div class="panel-row">
        <div class="panel-tile"><UIcon name="i-lucide-clock-3" /></div>
        <div class="panel-main"><div class="panel-title">{{ t("显示时区") }}</div></div>
        <div class="panel-side panel-side-timezone"><TimezonePicker /></div>
      </div>
    </div>
  </section>

  <UModal :open="confirming" :title="t('更新共议')" :description="t('从 v{value1} 更新到 v{value2}', { value1: update?.current, value2: update?.latest })" @update:open="(open) => !open && (confirming = false)">
    <template #body>
      <p class="panel-note"><UIcon name="i-lucide-info" />{{ t('本机服务{value1}会重启，进行中的执行会中断，重启后自动续跑。', { value1: state.hosting ? t('和运行中的托管实例') : "" }) }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="confirming = false">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" @click="install()">{{ t('更新并重启') }}</button>
      </div>
    </template>
  </UModal>

  <UModal :open="picking" :title="t('安装其他版本')" :description="t('当前 v{value1}，可以退回最近 10 个版本中的一个', { value1: versions?.current || update?.current || state.version })" @update:open="(open) => !open && (picking = false)">
    <template #body>
      <USelect v-model="chosen" :items="version_items" :loading="!versions" :disabled="!versions" class="version-select" :aria-label="t('版本')" />
      <p class="panel-note"><UIcon name="i-lucide-info" />{{ t('本机服务{value1}会重启，进行中的执行会中断，重启后自动续跑。旧版本不一定认得新版本写入的数据，退回后如有异常，再更新到最新版。', { value1: state.hosting ? t('和运行中的托管实例') : "" }) }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="picking = false">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" :disabled="!chosen" @click="install(chosen)">{{ t('安装并重启') }}</button>
      </div>
    </template>
  </UModal>

  <UModal :open="hosting_confirming" :title="state.hosting ? t('关闭托管服务') : t('开启托管服务')" @update:open="(open) => !open && (hosting_confirming = false)">
    <template #body>
      <p class="panel-note"><UIcon name="i-lucide-info" />{{ t('本机网站会重启，进行中的执行会中断，重启后自动续跑。') }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="hosting_confirming = false">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" @click="toggle_hosting">{{ state.hosting ? t('关闭并重启') : t('开启并重启') }}</button>
      </div>
    </template>
  </UModal>

  <UModal :open="Boolean(report)" :title="report?.ok ? t('已更新到 v{value1}', { value1: report?.version }) : t('更新失败')" :dismissible="false" @update:open="(open) => !open && reload_page()">
    <template #body>
      <ul class="update-steps">
        <li v-for="(step, index) in report?.steps || []" :key="index" :class="{ 'is-failed': step.failed }"><UIcon :name="step.failed ? 'i-lucide-circle-x' : 'i-lucide-circle-check'" />{{ step.text }}</li>
      </ul>
      <div class="panel-form-foot"><button type="button" class="panel-button is-primary" @click="reload_page()">{{ t('完成') }}</button></div>
    </template>
  </UModal>
</template>

<style scoped>
.runtime-row .panel-title, .version-row .panel-title { flex-wrap: nowrap; overflow: hidden; white-space: nowrap; }
.runtime-row .panel-button, .version-row .panel-button { min-inline-size: 9rem; justify-content: center; white-space: nowrap; }
.runtime-row:lang(en) .panel-title, .version-row:lang(en) .panel-title { flex-wrap: wrap; white-space: normal; overflow-wrap: anywhere; }
.runtime-row:lang(en) .panel-tag, .version-row:lang(en) .panel-tag { height: auto; min-height: 24px; }
.version-note { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; block-size: 3lh; }
/* The note changes with the switch's state; a fixed height keeps the rows below in place. */
.hosting-note { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; block-size: 2lh; }
@media (max-width: 560px) {
  .office-row { display: grid; grid-template-columns: 40px minmax(0, 1fr); gap: 6px 14px; }
  .office-row .panel-side { grid-column: 2; justify-self: start; }
  .office-row .panel-sub { overflow-wrap: anywhere; line-height: 18px; min-height: 3lh; }

  .hosting-note { -webkit-line-clamp: 3; block-size: 3lh; }
  .runtime-row .panel-button, .version-row .panel-button { min-inline-size: 0; inline-size: 7.6rem; padding-inline: 5px; }
  .service-row, :is(.runtime-row, .version-row):lang(en) {
    display: grid; grid-template-columns: 46px minmax(0, 1fr); gap: 6px 14px;
  }
  .service-row > .panel-side, :is(.runtime-row, .version-row):lang(en) > .panel-side {
    grid-column: 1 / -1; flex-wrap: wrap; justify-content: flex-end;
  }
}
@media (max-width: 350px) {
  .version-row { display: grid; grid-template-columns: 46px minmax(0, 1fr); gap: 6px 14px; }
  .version-row .panel-title { flex-wrap: wrap; white-space: normal; }
  .version-row > .panel-side { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .version-row .panel-button { inline-size: 100%; height: 42px; white-space: normal; }
}
.version-select { width: 100%; margin-bottom: 12px; }
.update-steps { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; font-size: 14px; }
.update-steps li { display: flex; align-items: flex-start; gap: 8px; overflow-wrap: anywhere; }
.update-steps li > [class*="icon"] { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; color: var(--panel-green); }
.update-steps li.is-failed { color: #dc2626; }
.update-steps li.is-failed > [class*="icon"] { color: #dc2626; }
</style>
