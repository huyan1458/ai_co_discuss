<script>
// Keep only active wizard sessions, including the pending password handoff, in memory.
let pending_wizard = null;
</script>

<script setup>
/**
 * Create a hosted account in one go: the account, its own Windows user, the shared programs it runs, its skills and
 * workflows, and its instance, each step shown as it runs and retried from where one failed. Ends with the password to
 * give and the account's page, where its command-line sign-ins and API keys are set.
 */
import { computed, inject, ref, watch } from "vue";
import { call, entry_address } from "./api.js";
import { t } from '../i18n.js';

const emit = defineEmits(["cancel", "done"]);
const { state, reload, notify } = inject("panel");
const wizard = pending_wizard || {
  name: ref(""), isolate: ref(state.value.platform === "win32"), start: ref(true),
  steps: ref([]), running: ref(false), password: ref(""), project_data_root: ref(""),
};
const { name, isolate, start, steps, running, password, project_data_root } = wizard;
const valid = computed(() => /^[a-z0-9][a-z0-9_-]{1,16}$/.test(name.value.trim()));
// Uppercase is unambiguous, so fold it as the user types instead of rejecting it.
watch(name, (value) => { const lower = value.toLowerCase(); if (lower !== value) name.value = lower; });
/** The first rule the typed name breaks, shown in place of the hint; empty while the name is empty or valid. */
const name_issue = computed(() => {
  const value = name.value.trim();
  if (!value || valid.value) return "";
  if (/[^a-z0-9_-]/.test(value)) return t('只能用小写字母、数字、下划线或短横线。');
  if (!/^[a-z0-9]/.test(value)) return t('须以字母或数字开头。');
  return t('至少 2 位。');
});

function plan() {
  const list = [{ key: "account", label: t('创建账号与文件夹') }];
  if (isolate.value) {
    list.push({ key: "os-user", label: t('创建独立的 Windows 用户'), note: t('电脑会弹出一次管理员确认，请点“是”') });
    // The shared programs are copied once; later accounts reuse them.
    if (!state.value.clis?.app || !state.value.clis?.python) list.push({ key: "runtime", label: t('安装隔离账号的程序副本（命令行程序、共议、Python）') });
  }
  list.push({ key: "env/init", label: isolate.value ? t('初始化 AI 环境（共议内置技能、系统提示词、随包工作流）') : t('安装随包工作流') });
  if (state.value.platform === "win32") list.push({ key: "protect", label: t('开启入口保护（只接受经入口和它自己的 AI 的访问）') });
  if (start.value) list.push({ key: "start", label: t('启动实例') });
  return list.map((item) => ({ ...item, status: "pending", error: "" }));
}

async function run_step(step, account) {
  if (step.key === "account") { const result = await call("accounts", { name: account, project_data_root: project_data_root.value.trim() }); password.value = result.password; return; }
  if (step.key === "runtime") { const result = await call("clis/install", {}); if (result.warnings?.length) throw new Error(result.warnings.join("；")); return; }
  await call(`accounts/${account}/${step.key}`, {});
}

/** Run the remaining steps in order; a failed one stops the run and can be retried. */
async function go() {
  if (running.value || finished.value) return;
  if (!steps.value.length) {
    pending_wizard = wizard;
    steps.value = plan();
  }
  running.value = true;
  const account = name.value.trim();
  for (const step of steps.value) {
    if (step.status === "done") continue;
    step.status = "running"; step.error = "";
    try { await run_step(step, account); step.status = "done"; }
    catch (failure) { step.status = "failed"; step.error = failure.message; await reload(); running.value = false; return; }
  }
  await reload();
  running.value = false;
  notify("info", t('账号 {value1} 已建好', { value1: account }));
}

const finished = computed(() => steps.value.length && steps.value.every((step) => step.status === "done"));
function leave(event) {
  const account = name.value.trim();
  pending_wizard = null;
  password.value = "";
  if (event === "done") emit("done", account);
  else emit("cancel");
}
async function copy(text) { try { await navigator.clipboard.writeText(text); notify("info", t('已复制')); } catch { notify("error", t('复制失败，请手动选中复制')); } }
const ICONS = { pending: "i-lucide-circle", running: "i-lucide-loader", done: "i-lucide-circle-check", failed: "i-lucide-circle-x" };
</script>

<template>
  <section>
    <div class="panel-form-head">
      <h2>{{ t('新建托管账号') }}</h2>
    </div>

    <form v-if="!steps.length" class="panel-form" @submit.prevent="valid && go()">
      <label class="panel-field">{{ t('账号名') }} <input v-model="name" class="panel-input" :placeholder="t('例如 zhang')" autocomplete="off" spellcheck="false" maxlength="17" autofocus />
        <small v-if="name_issue" class="is-error">{{ name_issue }}</small>
        <small v-else>{{ t('使用 2–17 位小写字母、数字、下划线或短横线，对方用这个账号名登录。') }}</small>
      </label>
      <label class="panel-field">{{ t('项目数据目录（可选）') }}<input v-model="project_data_root" class="panel-input" spellcheck="false" />
        <small>{{ t('填写尚未创建的账号专用目录的绝对路径，父目录须已存在。项目、工作区和成员草稿存入此处。') }}</small>
      </label>
      <label v-if="state.platform === 'win32'" class="new-check"><input v-model="isolate" type="checkbox" />
        <span><strong>{{ t('隔离（推荐）') }}</strong><small>{{ t('给它建一个独立的 Windows 用户：它的 AI 读不到你的个人文件，命令行登录和技能也和你分开。') }}</small></span></label>
      <label class="new-check"><input v-model="start" type="checkbox" />
        <span><strong>{{ t('建好后启动它的网站') }}</strong><small>{{ t('之后也可以在账号页启动或停止。') }}</small></span></label>
    </form>

    <div v-else class="panel-form">
      <ol class="new-steps">
        <li v-for="step in steps" :key="step.key" :class="`is-${step.status}`">
          <UIcon :name="ICONS[step.status]" :class="{ 'animate-spin': step.status === 'running' }" />
          <div><strong>{{ step.label }}</strong>
            <small v-if="step.status === 'running' && step.note">{{ step.note }}</small>
            <small v-if="step.error" class="is-error">{{ step.error }}</small></div>
        </li>
      </ol>
      <!-- The password exists from the first step on and is shown at once, so a later failed step cannot lose it. -->
      <template v-if="password">
        <p v-if="finished" class="panel-note"><UIcon name="i-lucide-circle-check" style="color: #16a34a" />{{ t('账号已创建。请将入口地址、账号名与下方密码交给使用者（密码仅显示一次）；随后在账号页{value1}配置 API 密钥。', { value1: isolate ? t('登录命令行、') : "" }) }}</p>
        <p v-else class="panel-note"><UIcon name="i-lucide-key-round" />{{ t('账号的登录密码如下，仅显示一次，请先复制保存。') }}</p>
        <div class="panel-secret"><span>{{ [entry_address(state.entry), name.trim(), password].filter(Boolean).join(' · ') }}</span>
          <button type="button" class="panel-icon-button" :aria-label="t('复制地址、账号和密码')" @click="copy(entry_address(state.entry) ? t('地址 {value1}，账号 {value2}，密码 {value3}', { value1: entry_address(state.entry), value2: name.trim(), value3: password }) : t('账号 {value1}，密码 {value2}', { value1: name.trim(), value2: password }))"><UIcon name="i-lucide-copy" /></button></div>
        <p v-if="!state.entry?.address" class="panel-note is-amber"><UIcon name="i-lucide-triangle-alert" />{{ t('登录入口没有开启自建中转或 Cloudflare 隧道，还没有可以发给使用者的地址。请在“概览 → 登录入口 → 托管账号入口”里开启。') }}</p>
      </template>
    </div>

    <div class="panel-form-foot">
      <template v-if="!steps.length">
        <button type="button" class="panel-button is-plain" @click="leave('cancel')">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" :disabled="!valid" @click="go"><UIcon name="i-lucide-plus" />{{ t('创建') }}</button>
      </template>
      <button v-else-if="finished && !running" type="button" class="panel-button is-primary" @click="leave('done')">{{ isolate ? t('下一步：登录命令行') : t('前往账号页') }}<UIcon name="i-lucide-arrow-right" /></button>
      <template v-else-if="!running">
        <button type="button" class="panel-button is-plain" @click="leave('cancel')">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" @click="go"><UIcon name="i-lucide-rotate-cw" />{{ t('从失败的一步重试') }}</button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.new-check { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
.new-check input { width: 16px; height: 16px; margin-top: 3px; accent-color: var(--panel-blue); }
.new-check span { display: flex; flex-direction: column; gap: 3px; font-size: 14px; }
.new-check small { color: var(--panel-faint); font-size: 12px; }
.new-steps { display: flex; flex-direction: column; gap: 14px; margin: 0; padding: 0; list-style: none; }
.new-steps li { display: flex; align-items: flex-start; gap: 10px; color: var(--panel-faint); }
.new-steps li > [class*="icon"] { width: 18px; height: 18px; flex-shrink: 0; margin-top: 2px; }
.new-steps li div { display: flex; flex-direction: column; gap: 3px; }
.new-steps strong { font-size: 14px; font-weight: 500; }
.new-steps small { font-size: 12px; }
.new-steps .is-running, .new-steps .is-done { color: var(--panel-text); }
.new-steps .is-done > [class*="icon"] { color: var(--panel-green); }
.new-steps .is-running > [class*="icon"] { color: var(--panel-blue); }
.new-steps .is-failed { color: #dc2626; }
.new-steps .is-error, .panel-field .is-error { color: #dc2626; }
</style>
