<script setup>
import { compact_datetime } from "./timezone.js";
/** New-discussion form: the user states the topic in their own words; the AI host drafts goal, background and boundaries. */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { format_duration } from "./LimitPicker.vue";
import ApiRequestsField from "./ApiRequestsField.vue";
import AutoDestroyField from "./AutoDestroyField.vue";
import ChainRoundsField from "./ChainRoundsField.vue";
import DiscussionLimits from "./DiscussionLimits.vue";
import GoalConfig from "./GoalConfig.vue";
import ExpertCard from "./ExpertCard.vue";
import ExtraDirectoriesField from "./ExtraDirectoriesField.vue";
import ProjectDirectoryField from "./ProjectDirectoryField.vue";
import RosterAdd from "./RosterAdd.vue";
import SchedulerSettings from "./SchedulerSettings.vue";
import ImageService from "./ImageService.vue";
import VideoService from "./VideoService.vue";
import WebSearchSettings from "./WebSearchSettings.vue";
import HostWorkflowSwitch from "./HostWorkflowSwitch.vue";
import HostStrategySettings from "./HostStrategySettings.vue";
import ExternalExpertCard from "./ExternalExpertCard.vue";
import WorkflowPicker from "./WorkflowPicker.vue";
import { picker_candidates } from "./workflow-categories.js";
import { use_workflow_library, workflow_key } from "./workflow-library.js";
import PlatformConfigDialog from "./PlatformConfigDialog.vue";
import { invite_after_creation } from "./external-members.js";
import { download_expert, expert_files_from_folder, expert_files_from_md, expert_files_from_zip } from "./workflow-files.js";
import { access_options } from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

const emit = defineEmits(["submit", "cancel"]);
const { view, bridge, is_running, act } = inject("discussion");
const EXPERT_CONTAINER = "new-expert-modes";
const platforms = Object.keys(bridge.identities).filter((name) => name !== "用户");
// The official row's order is the user's (user 2026-11-29, #16674): it orders the chips and decides quick creation's host.
const experts_order = computed(() => view.value.launch.create_preferences?.platform_order || []);
const experts = computed(() => {
  const rank = (name) => { const index = experts_order.value.indexOf(name); return index < 0 ? Infinity : index; };
  return [...platforms].sort((first, second) => rank(first) - rank(second));
});
/** Save a dragged official or preset order, keeping items not shown in their relative order. */
function reorder_experts(order) {
  if (order[0]?.startsWith(PRESET_PREFIX)) {
    bridge.reorder_expert_presets?.(order.map((value) => `global:${value.slice(PRESET_PREFIX.length)}`));
    return;
  }
  if (order[0]?.startsWith(PROJECT_PRESET_PREFIX)) {
    bridge.reorder_expert_presets?.(order.map((value) => value.slice(PROJECT_PRESET_PREFIX.length)));
    return;
  }
  bridge.write_create_preferences({ platform_order: [...order, ...experts.value.filter((name) => !order.includes(name))] });
}
const field_id = (key) => `new-room-${key}`;
const value = (key) => view.value.fields[field_id(key)] ?? "";
const write = (key, next) => bridge.write_field(field_id(key), next);

// Every new room is a collaboration room; a discussion is only an optional way to push it forward, opened right away or later.
const discussing = computed(() => Boolean(view.value.create_discussion));
// A goal is the other way to push the room forward; it also needs a host the local service wakes.
const goal = computed(() => view.value.create_goal);
const driven = computed(() => discussing.value || Boolean(goal.value));
const goal_config = ref(null);
const selected = computed(() => view.value.experts[EXPERT_CONTAINER] || {});
// Cards in the library are types; each selected name is one instance, e.g. Claude and Claude-2.
// The view lists members in platform order; remember the order they were added in so a new card lands at the end.
const added_order = ref([]);
const chosen_names = computed(() => Object.keys(selected.value).filter((name) => selected.value[name]));
watch(chosen_names, (names) => {
  added_order.value = [...added_order.value.filter((name) => names.includes(name)), ...names.filter((name) => !added_order.value.includes(name))];
}, { immediate: true });
const selected_names = computed(() => [...chosen_names.value].sort((left, right) => added_order.value.indexOf(left) - added_order.value.indexOf(right)));
/** Instances already taken from one library card. */
const instance_count = (platform) => selected_names.value.filter((name) => bridge.platform_of(name) === platform).length;
const library = ref(null);
const host = computed(() => value("host"));
// Members that submit their own answers can host; web members only read. The user is the client, never the host.
// A discussion's host is continued by the local service, so it cannot be a manual member.
const host_options = computed(() => selected_names.value.filter((name) => !driven.value || selected.value[name] !== "manual"));
const limit_picker = ref(null);
// A room needs the local service only for the members it wakes, smart scheduling or a discussion.
const woken_names = computed(() => selected_names.value.filter((name) => selected.value[name] === "cli"));
watch(chosen_names, names => {
  if (view.value.create_model_specialist && !names.includes(view.value.create_model_specialist))
    bridge.write_create_media({ model_specialist: "" });
});
// Smart scheduling alone also registers a room with the local service, even when every member is manual.
const automatic = computed(() => woken_names.value.length > 0 || scheduler_active.value || cwd_preset.value);
// Without the local service in this browser, the paired computer wakes members through the website.
const relay = computed(() => view.value.launch.available ? null : view.value.launch.relay);
const launchable = computed(() => view.value.launch.available || Boolean(relay.value));
// A project directory set before any member joins is remembered by the local service for members added later.
const cwd_preset = computed(() => view.value.launch.available ? Boolean(view.value.launch.workspace.cwd) : Boolean(relay.value && view.value.launch.workspace.local_project));
const launch_ready = (name) => {
  if (relay.value) return Boolean(relay.value.clients[bridge.platform_of(name)]);
  const profile = view.value.launch.profiles[name] || {};
  if (profile.adapter === "api") return Boolean(profile.base_url && profile.api_protocol && profile.api_key_ref && profile.model);
  return Boolean(profile.adapter && (profile.adapter === "antigravity" ? profile.ipc_directory : profile.executable));
};
const launching = computed(() => automatic.value && launchable.value);
const room_ready = computed(() => selected_names.value.length > 0 && woken_names.value.every(launch_ready) && (!woken_names.value.length || launchable.value));
// Smart scheduling runs in the local service, so it is offered whenever the service is connected.
const scheduling = computed(() => view.value.launch.available);
const scheduler_active = computed(() => scheduling.value && Boolean(view.value.launch.scheduler?.enabled));
// Always shown; when it cannot run yet, say what is missing instead of hiding it.
const scheduling_blocker = computed(() => !view.value.launch.available ? t("连接本机服务后可开启") : "");
const scheduler_unready = computed(() => {
  const scheduler = view.value.launch.scheduler || {};
  return scheduling.value && scheduler.enabled && !(scheduler.provider && scheduler.model && scheduler.api_key_ref);
});
const CONNECTION_POLL_MS = 3000;
const needs_connection = computed(() => automatic.value && !launchable.value);
let connection_timer = 0;
/** Why the create button is disabled, in the order the user can fix it. */
const blocker = computed(() => {
  if (workflow_reading.value) return t("正在读取工作流的成员卡片");
  if (workflow_missing.value.length) return t("工作流「{name}」需要 {names} 由本机唤醒；可重新选择或清除工作流", { name: chosen_workflow.value.label, names: workflow_missing.value.map((name) => bridge.member_label(name)).join(t("、")) });
  if (discussing.value && selected.value[host.value] !== "cli") return t("开启讨论需要先添加一位由本机唤醒的主持人");
  if (goal.value && selected.value[host.value] !== "cli") return t("开启 Goal 需要先添加一位由本机唤醒的主持人");
  if (goal.value && !goal.value.objective.trim()) return t("填写 Goal 目标");
  if (needs_connection.value) return t("先连接本机服务，或把成员改为手动启动");
  if (driven.value && !launchable.value) return t("先连接本机服务");
  const unready = woken_names.value.filter((name) => !launch_ready(name));
  if (unready.length && relay.value) return t("在电脑「{computer}」上配置 {names}", { computer: relay.value.name, names: unready.join(t("、")) });
  return unready.length ? t("补齐 {names} 的接入配置", { names: unready.join(t("、")) }) : scheduler_unready.value ? t("补齐决策模型配置，或移出决策模型") : "";
});
// While a chosen workflow's cards are still being read, the form is not what it will be, so it cannot be submitted yet.
const submit_disabled = computed(() => !room_ready.value || Boolean(blocker.value) || scheduler_unready.value || is_running("create") || workflow_reading.value);

/** Keep the host inside the selected members that answer by themselves. */
function ensure_host() {
  if (host_options.value.includes(host.value)) return;
  const next = host_options.value[0] || "";
  // A host picked by the program is not the user's edit, so a newer default template may still refill the form.
  if (host.value !== next) bridge.write_field(field_id("host"), next, { user: false });
}
// Keep the host valid after async default-template refills or template switches that omit host.
watch([host_options, host], ensure_host);
onMounted(() => {
  ensure_host();
  // The user connects in another window, so detect it here instead of asking them to recheck.
  connection_timer = window.setInterval(() => { if (needs_connection.value && !document.hidden) act("check_launch_connection"); }, CONNECTION_POLL_MS);
});
onBeforeUnmount(() => window.clearInterval(connection_timer));

// After creation the room may stay free, open a discussion or open a goal: one choice, since they exclude each other.
const DRIVE_OPTIONS = [{ value: "free", label: t("不开启") }, { value: "discussion", label: t("开启讨论") }, { value: "goal", label: t("开启 Goal") }];
// Machine-wide room preferences: stored in the local service and never saved into or overwritten by room templates.
const HOST_ACCESS_OPTIONS = [{ value: "read", label: t("只读") }, { value: "write", label: t("可写") }, { value: "auto", label: t("自动") }, { value: "full", label: t("全放开") }];
const host_access = computed(() => view.value.launch.create_preferences?.host_project_access || "read");
const DRIVE_HINTS = {
  free: t("成员被点名时工作，做完就停下等你。讨论和 Goal 都可以建房后再开启。"),
  discussion: t("主持人安排成员轮流发言，到上限或结束时停止。"),
  goal: t("主持人持续推进一个目标，房间空闲时自动接着做，直到完成、卡住或你结束。"),
};
const drive = computed(() => discussing.value ? "discussion" : goal.value ? "goal" : "free");

/** Pick how the new room moves forward; both a discussion and a goal need a host the local service wakes. */
function choose_drive(value) {
  if (value === "goal") bridge.write_create_goal({});
  else if (value === "discussion") bridge.write_create_discussion(true);
  else { bridge.write_create_discussion(false); bridge.write_create_goal(null); }
  nextTick(ensure_host);
}

/** A platform with local software can also join by hand; an API-only platform cannot. */
const has_local = (name) => bridge.launch_clients[name]?.some((item) => item.value !== "api");
/** Each member chooses its delivery: woken by the local service, or started by hand. A web AI joins as a manual member. */
// Manual needs no local software, so any platform can be pasted into whichever AI the user runs by hand.
const access_choices = (name) => driven.value && name === host.value ? [] : ["cli", "manual"];

/** Store one selected expert's delivery, already prepared by its card, and keep the host valid. */
function set_expert_mode(name, mode) {
  bridge.write_expert(EXPERT_CONTAINER, name, mode);
  ensure_host();
}

/** Explain delivery separately from whether the launcher has software configured. */
function expert_status(name) {
  if (relay.value) return launch_ready(name) ? { text: t("由电脑「{computer}」唤醒", { computer: relay.value.name }), tone: "ready" } : { text: t("电脑上尚未配置此软件"), tone: "warn" };
  const api = view.value.launch.profiles[name]?.adapter === "api";
  return launch_ready(name) ? { text: api ? t("已配置 API") : t("已配置本机软件"), tone: "ready" } : { text: api ? t("待补齐 API 配置") : t("待补齐接入配置"), tone: "warn" };
}

/** Describe a platform before adding an independent instance. */
function library_description(name) {
  if (instance_count(name)) return t("已加入 {count} 位 · 可继续添加", { count: instance_count(name) });
  return has_local(name) ? t("API / 本地 App / CLI / 手动启动") : t("API / 手动启动");
}

// Presets follow the platforms, after a divider; each adds a named instance already set up for its job.
const PRESET_PREFIX = "preset:";
const PROJECT_PRESET_PREFIX = "project-preset:";
const project_presets = computed(() => (bridge.project_presets ? view.value && bridge.project_presets() : view.value.launch.project_presets) || []);
const project_roots = computed(() => view.value.launch.create_project_roots || []);
const writable_project_roots = computed(() => project_roots.value.filter((root) => !root.readonly));
const multi_project_roots = computed(() => project_roots.value.length > 1);
let project_presets_timer = 0;
watch(
  () => [
    view.value.launch.available,
    view.value.launch.workspace?.cwd || "",
    JSON.stringify(view.value.launch.workspace?.extra_directories || []),
    view.value.launch.workspace?.local_project || "",
  ],
  ([avail, cwd, extras_json, local_project]) => {
    window.clearTimeout(project_presets_timer);
    const trimmed = String(cwd || "").trim();
    if (!avail || (!trimmed && !local_project)) {
      bridge.clear_project_presets();
      return;
    }
    const extras = JSON.parse(extras_json || "[]").map((path) => String(path || "").trim()).filter(Boolean);
    const norm = (path) => String(path || "").replace(/[\\/]+$/, "").toLowerCase();
    const matched = (view.value.launch.projects || []).find((item) => item.path && trimmed && norm(item.path) === norm(trimmed));
    project_presets_timer = window.setTimeout(() => {
      bridge.load_project_presets({
        cwd: trimmed,
        extra_directories: extras,
        project_id: local_project || matched?.id || "",
      }).catch(() => {});
    }, 180);
  },
  { immediate: true },
);
onBeforeUnmount(() => window.clearTimeout(project_presets_timer));

// Experts in and out of the presets (2026-11-22): an import waits here while the user decides on a conflict.
const expert_inputs = { md: ref(null), zip: ref(null), folder: ref(null) };
const expert_import = ref(null);
const expert_import_target = ref({ scope: "global", project_id: "" });
function trigger_expert_import(kind, target) {
  expert_import_target.value = target || { scope: "global", project_id: "" };
  expert_inputs[kind].value?.click();
}
const expert_items = computed(() => {
  const roots = writable_project_roots.value;
  const import_groups = roots.length
    ? [
      [
        { type: "label", label: t("导入到当前项目（{name}）", { name: roots[0].name }) },
        { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "project", project_id: roots[0].id }) },
        { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "project", project_id: roots[0].id }) },
        { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "project", project_id: roots[0].id }) },
      ],
      [
        { type: "label", label: t("导入到全局") },
        { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "global", project_id: "" }) },
        { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "global", project_id: "" }) },
        { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "global", project_id: "" }) },
      ],
    ]
    : [[
      { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "global", project_id: "" }) },
      { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "global", project_id: "" }) },
      { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "global", project_id: "" }) },
    ]];
  const project_exports = project_presets.value.map((preset) => ({
    label: t("导出「{value1}」（项目）", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  const global_exports = (view.value ? bridge.expert_presets() : []).map((preset) => ({
    label: t("导出「{value1}」", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  return [...import_groups, project_exports, global_exports].filter((group) => group.length);
});

async function export_preset(preset) {
  const is_project = preset?.scope === "project";
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    download_expert(await bridge.local_request("workflows", {
      action: "export-expert",
      preset: preset.name,
      scope: is_project ? "project" : "global",
      ...(is_project && preset.project_id ? { project_id: preset.project_id } : {}),
      ...(is_project && cwd ? { cwd } : {}),
    }));
  }
  catch (error) { bridge.notify("error", error.message); }
}

/** Read the chosen files, then import; a conflict stays open for the user to choose. */
async function read_expert(kind, event) {
  const list = [...event.target.files || []];
  event.target.value = "";
  if (!list.length) return;
  const target = expert_import_target.value;
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    const files = kind === "md" ? await expert_files_from_md(list[0]) : kind === "zip" ? await expert_files_from_zip(list[0]) : await expert_files_from_folder(list);
    await import_expert_files({
      files,
      scope: target.scope || "global",
      ...(target.scope === "project" && target.project_id ? { project_id: target.project_id } : {}),
      ...(target.scope === "project" && cwd ? { cwd } : {}),
      ...(target.scope === "project" && view.value.launch.workspace?.extra_directories?.length ? { extra_directories: view.value.launch.workspace.extra_directories } : {}),
    });
  } catch (error) { bridge.notify("error", error.message); }
}

async function import_expert_files(input) {
  try {
    const result = await bridge.import_expert(input);
    const notes = [t("已导入专家「{value1}」", { value1: result.preset.label || result.preset.name })];
    if (result.ignored?.length) notes.push(t("已忽略：{value1}", { value1: result.ignored.join("、") }));
    // Imported either way; until fixed, the preset's chip is greyed (software) or its card is marked (model).
    if (result.needs_platform) notes.push(t("本机未配置它的软件，点它的按钮去配置后才能加入"));
    else if (result.unknown_model) notes.push(t("本机这个软件没有模型 {value1}，加入后在卡片背面改成列表里的模型并“更新预设”", { value1: result.unknown_model }));
    bridge.notify(result.ignored?.length || result.needs_platform || result.unknown_model ? "warning" : "info", notes.join("；"));
    expert_import.value = result.knowledge === "kept" ? { input, kind: "knowledge", name: result.preset.name } : null;
  } catch (error) {
    if (error.code === "expert_preset_exists") expert_import.value = { input, kind: "preset", message: error.message };
    else { expert_import.value = null; bridge.notify("error", error.message); }
  }
}
// An AI on another computer joins like a manual member: its card here holds the invitation's choices, and the room
// generates the invitation once it exists. The same chip and card as the invite dialog.
const EXTERNAL_CHIP = "external:computer";
// External expert cards, each `{ id, draft }`; the same AI may be invited more than once.
const external_drafts = ref([]);
let external_seq = 0;
const panel_directories = computed(() => [view.value.launch.workspace?.cwd, ...(view.value.launch.workspace?.extra_directories || [])].filter(Boolean));
// A platform not set up yet stays grey at the end of its row; its chip opens the setup instead of adding a member.
const configuring = ref("");
const unconfigured_chip = (name) => bridge.platform_configured(name) ? {} : { unconfigured: true, title: t("未配置，点击配置"), aria_label: t("配置 {value1}", { value1: bridge.default_name(bridge.platform_of(name)) }) };
function configure_platform(value) {
  if (value.startsWith(PROJECT_PRESET_PREFIX)) {
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === value.slice(PROJECT_PRESET_PREFIX.length));
    configuring.value = bridge.platform_of(preset?.name || value.split(":").at(-1));
    return;
  }
  configuring.value = bridge.platform_of(value.startsWith(PRESET_PREFIX) ? value.slice(PRESET_PREFIX.length) : value);
}
const library_items = computed(() => [...experts.value.map((name) => ({ value: name, name: bridge.default_name(name), ...bridge.identities[name], sortable: true,
  disabled: !bridge.launch_clients[name], title: library_description(name), aria_label: t("添加 {name} 实例", { name }), ...unconfigured_chip(name) })),
  ...view.value && bridge.expert_presets().map((preset, index) => ({ value: PRESET_PREFIX + preset.name, name: preset.label || preset.name, ...bridge.identities[bridge.platform_of(preset.name)],
    separated: index === 0, sortable: true, title: preset.description || t("专家预设"), aria_label: t("添加预设 {name}", { name: preset.label || preset.name }), removable: true, ...unconfigured_chip(preset.name) })),
  ...project_presets.value.map((preset) => ({
    value: PROJECT_PRESET_PREFIX + bridge.preset_key(preset),
    name: preset.label || preset.name,
    ...bridge.identities[bridge.platform_of(preset.name)],
    row: t("项目预设"),
    tag: multi_project_roots.value && preset.project_name ? preset.project_name : preset.readonly ? t("只读") : "",
    title: [
      preset.project_name ? `${t("项目")}：${preset.project_name}` : "",
      preset.readonly ? t("只读目录") : "",
      preset.description || t("项目专家预设"),
    ].filter(Boolean).join(" · "),
    aria_label: t("添加项目预设 {name}", { name: preset.label || preset.name }),
    sortable: true,
    removable: !preset.readonly,
    ...unconfigured_chip(preset.name),
  })),
  ...view.value.launch.available || view.value.launch.remote ? [{ value: EXTERNAL_CHIP, name: t("外部专家"), icon: "/icons/external-expert.svg", style: "external",
    row: t("外部"), title: t("对方电脑上的 AI，只读本房间开放的内容"), aria_label: t("邀请外部专家") }] : []]);

/** Remove a global or project preset from the add row. */
function remove_preset(value) {
  if (value.startsWith(PROJECT_PRESET_PREFIX)) {
    const key = value.slice(PROJECT_PRESET_PREFIX.length);
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === key);
    if (!preset) return;
    bridge.delete_expert_preset({
      name: preset.name,
      id: preset.id,
      scope: "project",
      project_id: preset.project_id,
      cwd: view.value.launch.workspace?.cwd || "",
      label: preset.label || preset.name,
    });
    return;
  }
  bridge.delete_expert_preset(value.slice(PRESET_PREFIX.length));
}

/** Admit one library role, woken by the local service until its card says otherwise; a preset adds its own named instance. */
function add_expert(name) {
  if (name === EXTERNAL_CHIP) { external_drafts.value = [...external_drafts.value, { id: ++external_seq, draft: {} }]; return; }
  if (!selected_names.value.length) nextTick(apply_host_access);
  if (name.startsWith(PROJECT_PRESET_PREFIX)) {
    const key = name.slice(PROJECT_PRESET_PREFIX.length);
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === key);
    if (preset) bridge.add_preset(EXPERT_CONTAINER, preset, "cli");
    return ensure_host();
  }
  if (name.startsWith(PRESET_PREFIX)) {
    const preset = bridge.expert_presets().find((item) => item.name === name.slice(PRESET_PREFIX.length));
    if (preset) bridge.add_preset(EXPERT_CONTAINER, preset, "cli");
    return ensure_host();
  }
  if (!bridge.launch_clients[name]) return;
  bridge.default_launch_entry(name);
  // A card already in use adds another instance with its own session, model and effort.
  if (instance_count(name)) bridge.add_instance(EXPERT_CONTAINER, name, "cli");
  else {
    bridge.clear_card_drafts(name);
    set_expert_mode(name, "cli");
  }
  ensure_host();
}

/** The first member of a new room starts with the 房间偏好 host access, unless its card already asks for more or its software lacks that level. */
function apply_host_access() {
  const level = view.value.launch.create_preferences?.host_project_access;
  const [name] = selected_names.value;
  if (!name || !level || level === "read" || !bridge.launch_can_set_access(name, view.value.launch)) return;
  const profile = view.value.launch.profiles[name] || {};
  if ((profile.project_access || "read") !== "read") return;
  if (access_options(profile.adapter, bridge.full_only_hint(profile.adapter)).find((option) => option.value === level)?.disabled) return;
  bridge.write_launch(name, "project_access", level);
}

/** Remove a role, repair the host and return keyboard focus to the library entry. */
function remove_expert(name) {
  set_expert_mode(name, "");
  // A member the workflow added that the user removes is no longer the workflow's to take back: added again by hand
  // under the same name, it is the user's, and clearing or switching the workflow keeps it.
  const current = chosen_workflow.value;
  if (current?.auto?.includes(name)) bridge.write_create_workflow({ ...current, auto: current.auto.filter((item) => item !== name) });
  nextTick(() => library.value?.focus_first());
}

/** Apply the button's readiness checks to every submission, then settle any unfinished wheel gesture. */
function submit(options) {
  if (submit_disabled.value) return;
  limit_picker.value?.settle();
  goal_config.value?.settle();
  // The room this submission creates generates the invitation when it opens (ChannelWorkspace).
  // Reading needs a directory: without one picked here the invitation can only be for discussing.
  const drafts = external_drafts.value.map((item) => item.draft).filter((draft) => draft.level);
  invite_after_creation.value = drafts.length ? { drafts, known: (view.value.rooms || []).map((item) => item.id), at: Date.now() } : null;
  emit("submit", options?.auto_archive ? options : undefined);
}

// Quick creation (user 2026-11-28, #16256): fill a title, add the first official expert if none, create right away;
// the room then archives itself after a day without messages, and every message restarts that day.
const QUICK_ARCHIVE_DAYS = 1;
/** Fill what quick creation can, then create, or say what still blocks it. */
async function quick_create() {
  let added = "";
  if (!selected_names.value.length) {
    // The same readiness the create button checks, so the chosen expert can actually start (also through a paired computer).
    added = experts.value.find((item) => bridge.launch_clients[item] && (bridge.default_launch_entry(item), bridge.launch_ready(item))) || "";
    if (!added) return bridge.notify("error", t("还没有可直接唤醒的 AI：请先配置本机 AI 的接入"));
    add_expert(added);
    await nextTick();
  }
  if (submit_disabled.value) {
    // Leave the form as the user had it, so trying again picks afresh.
    if (added) remove_expert(added);
    return bridge.notify("warning", blocker.value ? t("还差：{reason}", { reason: blocker.value }) : t("暂时无法创建"));
  }
  if (!value("title").trim()) {
    write("title", t("快速房间 {time}", { time: compact_datetime(Date.now()) }));
  }
  submit({ auto_archive: QUICK_ARCHIVE_DAYS });
}

// The workflow the room starts with (#24780): choosing one adds a member per card beside the ones the user picked, and a
// project workflow also chooses its project; switching or clearing takes back only what the last choice added. The room
// is created with the binding in the same launch, so its first wake already follows the workflow.
const workflow_library = use_workflow_library();
const chosen_workflow = computed(() => view.value.create_workflow || null);
const workflow_open = ref(false), workflow_reading = ref(false), workflow_listed = ref(Boolean(workflow_library.all_list.value));
let workflow_request = 0;
const workflow_candidates = computed(() => picker_candidates(workflow_library.all_list.value
  ? [...workflow_library.all_project.value, ...workflow_library.all_global.value] : workflow_library.global_workflows.value));
// Cards whose member was removed or switched to manual: the launch could not bind them, so creating waits.
const workflow_missing = computed(() => chosen_workflow.value ? Object.values(chosen_workflow.value.members).filter((name) => selected.value[name] !== "cli") : []);
// A project workflow's own `project_id` comes from its folder's path; the list also gives `saved_project_id`, the saved
// project (as this computer and a paired device list it) that folder is, and only that chooses the project here.
const workflow_project = (target) => target.saved_project_id
  ? ((relay.value ? relay.value.projects : view.value.launch.projects) || []).find((project) => project.id === target.saved_project_id) : null;
const same_path = (left, right) => String(left || "").replace(/[\\/]+$/, "").toLowerCase() === String(right || "").replace(/[\\/]+$/, "").toLowerCase();
watch(workflow_open, (open) => {
  if (open) workflow_library.load_all()?.finally?.(() => { workflow_listed.value = true; });
});

/** Take back the members the last chosen workflow added that are still in the form, and forget the workflow. */
function drop_workflow() {
  for (const name of chosen_workflow.value?.auto || []) if (selected.value[name]) set_expert_mode(name, "");
  bridge.write_create_workflow(null);
}

/** A choice still being read is dropped: its late result must not reach the form. */
function cancel_workflow_read() {
  workflow_request++;
  workflow_reading.value = false;
}
onBeforeUnmount(cancel_workflow_read);

/** Clear the workflow (the "×", or its project directory changed): a choice still being read is dropped too. */
function clear_workflow() {
  cancel_workflow_read();
  drop_workflow();
}

/** Choose a workflow: read its cards, put its project in place, add one member per card (and a host if there is none). */
async function choose_workflow(target) {
  workflow_open.value = false;
  if (chosen_workflow.value && workflow_key(chosen_workflow.value) === workflow_key(target)) { cancel_workflow_read(); return; }
  const request = ++workflow_request;
  workflow_reading.value = true;
  let workflow;
  try { workflow = await bridge.local_request("workflows", { action: "get", id: target.id, scope: target.scope || "global", ...(target.scope === "project" ? { project_id: target.project_id } : {}) }); }
  catch (error) { if (request === workflow_request) bridge.notify("error", error.message); return; }
  finally { if (request === workflow_request) workflow_reading.value = false; }
  if (request !== workflow_request) return;
  const project = target.scope === "project" ? workflow_project(target) : null;
  if (target.scope === "project" && !project) return bridge.notify("error", t("找不到工作流「{name}」所属的项目，请先在项目目录里添加该项目", { name: workflow.label || target.id }));
  drop_workflow();
  if (project) relay.value ? bridge.write_launch("workspace", "local_project", project.id) : bridge.write_launch("workspace", "cwd", project.path);
  const auto = [];
  // The host organizes the workflow, so a form without members first gets the same host quick creation would add.
  if (!selected_names.value.length) {
    const host_name = experts.value.find((item) => bridge.launch_clients[item] && (bridge.default_launch_entry(item), bridge.launch_ready(item)));
    if (host_name) { add_expert(host_name); auto.push(host_name); }
  }
  const members = {};
  for (const agent of workflow.agents || []) {
    const name = bridge.add_preset(EXPERT_CONTAINER, bridge.workflow_preset(agent), "cli");
    members[agent.card] = name;
    auto.push(name);
  }
  bridge.write_create_workflow({ scope: target.scope || "global", id: target.id, label: workflow.label || target.label || target.id,
    ...(project ? { project_id: target.project_id, saved_project_id: project.id, project_name: project.name } : {}), members, auto });
  nextTick(ensure_host);
}

// 新建房间并启用 from the 工作流 page hands its workflow over once the panel is open.
watch(workflow_library.create_start, (target) => {
  if (!target) return;
  workflow_library.create_start.value = null;
  choose_workflow(target);
}, { immediate: true });
// A project workflow belongs to its project: choosing another directory (or none) drops it, and says why.
watch(() => [view.value.launch.workspace?.cwd || "", view.value.launch.workspace?.local_project || ""], ([cwd, local_project]) => {
  const current = chosen_workflow.value;
  if (current?.scope !== "project") return;
  const project = workflow_project(current);
  if (project && (relay.value ? local_project === project.id : same_path(cwd, project.path))) return;
  clear_workflow();
  bridge.notify("warning", t("已清除工作流「{name}」：它属于项目「{project}」，项目目录已更换", { name: current.label, project: current.project_name || current.project_id }));
});

const summary = computed(() => {
  const names = Object.keys(selected.value);
  const parts = [chosen_workflow.value ? t("工作流「{name}」", { name: chosen_workflow.value.label }) : t("协作房间"), names.length ? t("{count} 位 AI", { count: names.length }) : t("暂无成员"), host.value ? t("{name} 主持", { name: bridge.member_label(host.value) }) : t("暂无主持人")];
  if (external_drafts.value.length) parts.splice(2, 0, t("{count} 位外部专家待签到", { count: external_drafts.value.length }));
  if (discussing.value) {
    const rounds = value("limit-max_rounds"), minutes = value("limit-max_minutes");
    parts.push(t("开启讨论"), [rounds && Number(rounds) ? t("{count} 轮", { count: rounds }) : t("不限轮次"), minutes && Number(minutes) ? format_duration(Number(minutes)) : t("不限时长")].join(" / "));
  }
  if (goal.value) parts.push(t("开启 Goal"));
  return parts.join(" · ");
});
</script>

<template>
  <div class="create-discussion">
    <form id="create-discussion-form" v-keep-reading class="create-scroll dialog-form" @submit.prevent="submit">
      <section class="create-section">
        <h3><span>1</span>{{ t("这次做什么") }}</h3>
        <UFormField class="create-title-field" :label="t('话题名称')" required><UInput :model-value="value('title')" :maxlength="80" required autofocus size="lg" :placeholder="t('这次要一起做什么？')" class="w-full" @update:model-value="write('title', $event)" /></UFormField>
        <UFormField class="create-project-field" :label="t('项目目录（可选）')" :description="view.launch.available ? t('本机唤醒的成员在此目录读写文件；不选则使用草稿空间，为这个房间单独建一个文件夹。') : relay ? t('由电脑「{computer}」唤醒的成员在所选项目中读写文件；不选则各用软件默认目录。', { computer: relay.name }) : t('连接本机服务后可指定：本机唤醒的成员将在此目录读写文件。')">
          <ProjectDirectoryField :disabled="!launchable">
            <!-- Holds the place of the other rows' remove button, so their folder buttons line up. -->
            <template v-if="view.launch.available && view.launch.workspace.extra_directories?.length" #actions><span class="create-project-spacer" aria-hidden="true" /></template>
          </ProjectDirectoryField>
          <!-- Rarely needed, so only a link under the main directory until the first extra one is added. -->
          <ExtraDirectoriesField v-if="view.launch.available && view.launch.workspace.cwd" class="create-extra-directories" :model-value="view.launch.workspace.extra_directories || []"
            @update:model-value="bridge.write_launch('workspace', 'extra_directories', $event.length ? $event : undefined)" />
        </UFormField>
      </section>

      <section class="create-section">
        <h3><span>2</span>{{ t("谁来参与") }}</h3>
        <PlatformConfigDialog v-model="configuring" />
        <div class="create-workflow">
          <span id="create-workflow-label">{{ t("工作流") }}</span>
          <UPopover v-model:open="workflow_open" :content="{ align: 'start', sideOffset: 6 }" :ui="{ content: 'create-workflow-popover' }">
            <button type="button" class="create-workflow-trigger" :class="{ 'is-empty': !chosen_workflow }" aria-labelledby="create-workflow-label" :disabled="!launchable"
              :title="!launchable ? t('连接本机服务后可选工作流') : chosen_workflow ? t('工作流「{name}」：已按卡片带入成员', { name: chosen_workflow.label }) : t('选一个工作流，按它的卡片带入成员，创建时一并启用')">
              <UIcon :name="workflow_reading ? 'i-lucide-loader-circle' : 'i-lucide-network'" :class="{ 'animate-spin': workflow_reading }" />
              <span>{{ chosen_workflow ? chosen_workflow.label : t("不使用工作流") }}</span>
              <small v-if="chosen_workflow?.project_name">{{ chosen_workflow.project_name }}</small>
              <UIcon name="i-lucide-chevron-down" class="create-workflow-chevron" />
            </button>
            <template #content>
              <div class="create-workflow-panel">
                <WorkflowPicker v-if="workflow_candidates.length || !workflow_listed" :items="workflow_candidates" :loading="!workflow_candidates.length && !workflow_listed"
                  :selected="chosen_workflow ? workflow_key(chosen_workflow) : ''" max-height="min(46vh, 330px)" @pick="choose_workflow" />
                <p v-else class="create-workflow-empty">{{ t("还没有可用的工作流。可在左栏“工作流”页新建或导入。") }}</p>
              </div>
            </template>
          </UPopover>
          <UButton v-if="chosen_workflow || workflow_reading" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('清除工作流')" :title="t('清除工作流：撤下它带入的成员，你自己加的保留')" @click="clear_workflow" />
        </div>
        <RosterAdd ref="library" :label="t('添加 AI')" :primary-label="t('官方')" :items="library_items" @add="add_expert" @configure="configure_platform" @remove="remove_preset" @reorder="reorder_experts" />
        <div class="create-expert-io">
          <UDropdownMenu :items="expert_items" :ui="{ content: 'channel-menu' }"><UButton :label="t('导入导出专家')" icon="i-lucide-arrow-down-up" size="xs" color="neutral" variant="ghost" /></UDropdownMenu>
          <input :ref="expert_inputs.md" type="file" accept=".md,text/markdown" hidden @change="read_expert('md', $event)" />
          <input :ref="expert_inputs.zip" type="file" accept=".zip,application/zip" hidden @change="read_expert('zip', $event)" />
          <input :ref="expert_inputs.folder" type="file" webkitdirectory hidden @change="read_expert('folder', $event)" />
          <div v-if="expert_import" class="create-expert-conflict" role="alert">
            <span>{{ expert_import.kind === 'preset' ? expert_import.message : t('本机已有这位专家的知识库，已保留本机的') }}</span>
            <UButton v-if="expert_import.kind === 'preset'" :label="t('覆盖')" size="xs" color="error" variant="soft" @click="import_expert_files({ ...expert_import.input, overwrite_preset: true })" />
            <UButton v-else :label="t('用导入的替换（原来的会备份）')" size="xs" color="warning" variant="soft" @click="import_expert_files({ ...expert_import.input, overwrite_preset: true, replace_knowledge: true })" />
            <UButton :label="expert_import.kind === 'preset' ? t('取消') : t('保留本机的')" size="xs" color="neutral" variant="ghost" @click="expert_import = null" />
          </div>
        </div>
        <div v-if="selected_names.length || external_drafts.length" class="create-experts" role="group" :aria-label="t('参与的 AI')">
          <ExpertCard v-for="name in selected_names" :key="name" :name="name" :mode="selected[name]" :choices="access_choices(name)"
            :status="expert_status(name)" :host="host === name" :hostable="host_options.includes(name)" hosting
            :project-roots="project_roots" :cwd="view.launch.workspace?.cwd || ''"
            @host="write('host', name)" @remove="remove_expert(name)" @mode="set_expert_mode(name, $event)" />
          <ExternalExpertCard v-for="item in external_drafts" :key="`external-${item.id}`" v-model:draft="item.draft" :paths="panel_directories" @remove="external_drafts = external_drafts.filter((entry) => entry !== item)" />
        </div>
        <p v-else class="create-experts-empty">{{ t("请至少添加一位成员。同一平台可添加多位，各自独立会话。") }}</p>
        <div v-if="selected_names.length" class="fine-print create-hint create-host-hint">
          <UIcon name="i-lucide-crown" />
          <span>{{ host_options.length ? t('点卡片上的皇冠指定主持人：没 @ 任何人的消息由它分配；其他成员只在被你或主持人点名时发言。') : t('需要一位本地 AI 做主持人，没 @ 的消息才有人接。') }}</span>
        </div>
        <SchedulerSettings :free="true" :blocker="scheduling_blocker" />
        <ImageService v-if="view.launch.available || view.launch.remote" :enabled="view.create_image_generation"
          :mode="view.create_image_mode" @update:enabled="bridge.write_create_image_generation"
          @update:mode="bridge.write_create_media({ image_mode: $event })" />
        <VideoService v-if="view.launch.available || view.launch.remote" :enabled="view.create_video_generation"
          @update:enabled="bridge.write_create_media({ video_generation: $event })" />
        <ImageService v-if="view.launch.available || view.launch.remote" model-service :enabled="view.create_model_generation"
          :specialist="view.create_model_specialist" :specialist-options="selected_names.map(name => ({ value: name, label: bridge.display_name(name) }))"
          @update:specialist="bridge.write_create_media({ model_specialist: $event })"
          @update:enabled="bridge.write_create_media({ model_generation: $event })" />
        <WebSearchSettings v-if="view.launch.available || view.launch.remote" />
      </section>

      <section class="create-section">
        <h3><span>3</span>{{ t("协作方式（可选）") }}</h3>
        <div class="create-strategy">
          <span>{{ t("主持策略") }}</span>
          <HostStrategySettings loose :model-value="view.create_host_strategy || ''" @update:model-value="bridge.write_create_host_strategy?.($event)" />
        </div>
        <div class="create-drive">
          <span>{{ t("创建后") }}</span>
          <div class="expert-card-modes" role="radiogroup" :aria-label="t('创建后的推进方式')">
            <button v-for="option in DRIVE_OPTIONS" :key="option.value" type="button" role="radio" :aria-checked="drive === option.value" @click="choose_drive(option.value)">{{ option.label }}</button>
          </div>
        </div>
        <p class="fine-print create-drive-hint">{{ DRIVE_HINTS[drive] }}</p>
        <template v-if="discussing">
          <UFormField :label="t('讨论目标')" :description="t('写下问题、背景和顾虑，主持人据此推进。')"><UTextarea :model-value="value('goal')" :maxlength="1000" :rows="4" autoresize :maxrows="10" :placeholder="t('例如：我们在 A、B 两个方案之间犹豫，主要顾虑是成本和上线时间……')" class="w-full" @update:model-value="write('goal', $event)" /></UFormField>
          <DiscussionLimits ref="limit_picker" :rounds="Number(value('limit-max_rounds'))" :minutes="Number(value('limit-max_minutes'))" :named_followup="Boolean(view.named_followup)"
            @update:rounds="write('limit-max_rounds', String($event))" @update:minutes="write('limit-max_minutes', String($event))" @update:named_followup="bridge.write_named_followup($event)" />
        </template>
        <GoalConfig v-if="goal" ref="goal_config" :objective="goal.objective" :continues="goal.max_continues" :minutes="goal.max_minutes" :idle="goal.idle_seconds ?? 120"
          @update:objective="bridge.write_create_goal({ objective: $event })" @update:continues="bridge.write_create_goal({ max_continues: $event })" @update:minutes="bridge.write_create_goal({ max_minutes: $event })" @update:idle="bridge.write_create_goal({ idle_seconds: $event })" />
      </section>

      <div class="create-accordions">
        <details class="create-advanced" :open="Boolean(view.launch.create_preferences?.advanced_open)" @toggle="bridge.write_create_preferences({ advanced_open: $event.target.open })">
          <summary><UIcon name="i-lucide-chevron-right" class="create-advanced-icon" />{{ t("高级设置") }}</summary>
          <HostWorkflowSwitch v-if="view.launch.available || view.launch.remote" :model-value="Boolean(view.create_host_workflows)" :permissions="view.create_host_permissions" @update:model-value="bridge.write_create_host_workflows($event)" />
          <ChainRoundsField :title="t('连续派活上限')" class="create-advanced-field" :model-value="view.create_chain_rounds" @update:model-value="bridge.write_create_chain_rounds($event)" />
          <ApiRequestsField v-if="view.launch.available || view.launch.remote" :title="t('API 请求上限')" class="create-advanced-field" :model-value="view.create_api_max_requests" @update:model-value="bridge.write_create_api_max_requests($event)" />
          <AutoDestroyField :title="t('自动销毁')" class="create-advanced-field" :model-value="view.create_auto_destroy" @update:model-value="bridge.write_create_auto_destroy($event)" />
          <p class="create-advanced-note">{{ t("建房后可在房间页修改。这里的临时改动仅对本次建房生效；如需长期沿用，请打开顶栏的房间模板选择器保存（不含“自动销毁”）。") }}</p>
        </details>

        <details class="create-advanced">
          <summary><UIcon name="i-lucide-chevron-right" class="create-advanced-icon" />{{ t("本机房间偏好") }}</summary>
          <div class="create-preferences">
            <p class="create-preferences-note">{{ t("保存在本机，修改即时生效，不随房间模板保存或覆盖。") }}</p>
            <div class="create-preference-item">
              <div class="create-preference-row">
                <span id="create-host-access-label" class="create-preference-title">{{ t("主持人默认权限") }}</span>
                <div class="expert-card-modes create-host-access" :class="{ 'is-locked': !view.launch.available }" role="radiogroup" aria-labelledby="create-host-access-label">
                  <button v-for="option in HOST_ACCESS_OPTIONS" :key="option.value" type="button" role="radio" :disabled="!view.launch.available" :aria-checked="host_access === option.value" @click="bridge.write_create_preferences({ host_project_access: option.value })">{{ option.label }}</button>
                </div>
              </div>
              <small class="create-preference-help">{{ view.launch.available ? t("新建房间时主持人的项目权限；软件不支持时为只读。") : t("连接本机服务后可设置。") }}</small>
            </div>
            <div class="create-preference-item">
              <ChainRoundsField no-help :title="t('关联房间互传上限')" :name="t('关联房间互传条数')" :unlimited-label="t('关联房间互传条数不限')" :unit="t('条')" :disabled="!view.launch.available" :model-value="view.create_relay_rounds ?? 0" @update:model-value="bridge.write_create_relay_rounds($event)" />
              <small class="create-preference-help">{{ view.launch.available ? t("本机所有关联房间共用，修改立即生效；你在任一房间发言后重新计数。") : t("连接本机服务后可设置。") }}</small>
            </div>
          </div>
        </details>
      </div>
    </form>
    <footer class="create-footer">
      <div v-if="needs_connection" class="create-connect" role="status">
        <p><UIcon name="i-lucide-plug-zap" />{{ t("本机服务未连接，连接后才能唤醒本机 AI。在运行 AI 的电脑上执行下面的命令并完成网页授权，连上后自动检测。") }}</p>
        <div class="create-connect-command"><code>{{ view.launch.connect_command }}</code><UButton icon="i-lucide-copy" :aria-label="t('复制本机连接命令')" variant="ghost" color="neutral" @click="act('copy', view.launch.connect_command)" /></div>
      </div>
      <div class="create-footer-row">
        <span class="create-summary" :class="{ 'is-blocked': blocker }" :title="blocker || summary" role="status"><UIcon v-if="blocker" name="i-lucide-circle-alert" />{{ blocker ? t("还差：{reason}", { reason: blocker }) : selected_names.length || driven ? summary : "" }}</span>
        <UButton class="create-cancel" :label="t('取消')" color="neutral" variant="ghost" @click="emit('cancel')" />
        <UButton class="channel-primary-button" icon="i-lucide-zap" :label="t('快速创建')" :title="t('自动填房间名、加入第一位官方专家并直接创建；房间 1 天没有新消息就自动存档')" :disabled="is_running('create')" @click="quick_create" />
        <UButton type="submit" form="create-discussion-form" class="channel-primary-button" :icon="launching ? 'i-lucide-play' : 'i-lucide-plus'" :label="discussing ? t('创建并开启讨论') : goal ? t('创建并开启 Goal') : automatic ? t('创建并连接') : t('创建协作房间')" :disabled="submit_disabled" :loading="is_running('create')" />
      </div>
    </footer>
  </div>
</template>

<style scoped>
.create-workflow { display: flex; align-items: center; gap: 10px; min-width: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.create-workflow > span { flex-shrink: 0; }
.create-workflow-trigger { display: inline-flex; flex: 0 1 auto; align-items: center; gap: 6px; min-width: 0; max-width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--channel-edge-control, var(--ui-border)); border-radius: 8px; color: var(--ui-text-highlighted); font-size: 13px; }
.create-workflow-trigger.is-empty { color: var(--ui-text-muted); }
.create-workflow-trigger:hover:not(:disabled) { border-color: var(--ui-border-accented); }
.create-workflow-trigger:disabled { opacity: .55; cursor: default; }
.create-workflow-trigger > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.create-workflow-trigger > small { flex-shrink: 1; min-width: 0; overflow: hidden; color: var(--ui-text-dimmed); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.create-workflow-trigger > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.create-workflow-panel { width: min(600px, calc(100vw - 32px)); padding: 12px; }
.create-workflow-empty { margin: 0; padding: 16px 4px; color: var(--ui-text-muted); font-size: 13px; }
.create-expert-io { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
.create-expert-conflict { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; color: var(--ui-text-muted); }
/* A fixed height keeps the dialog still when switching room use or delivery adds or removes sections. */
.create-discussion { display: flex; flex-direction: column; height: min(78dvh, 820px); }
.create-scroll { flex: 1; min-height: 0; }
.create-drive { display: flex; align-items: center; gap: 10px; color: var(--ui-text-dimmed); font-size: 12px; }
.create-drive > span { flex-shrink: 0; }
/* 主持策略 takes the same label column as 创建后 below it; its chips and note fill the rest. */
.create-strategy { display: flex; align-items: flex-start; gap: 10px; color: var(--ui-text-dimmed); font-size: 12px; }
.create-strategy > span { flex-shrink: 0; line-height: 28px; }
.create-strategy > .host-strategy { flex: 1; }
.create-project-spacer { flex-shrink: 0; width: 24px; }
.create-drive > .expert-card-modes { width: 300px; max-width: 100%; }
.create-drive-hint { margin: -4px 0 0; }
.create-scroll { overflow-y: auto; scrollbar-gutter: stable; scrollbar-width: thin; scrollbar-color: var(--ui-border-accented) transparent; padding: 12px 26px 24px; gap: 26px !important; }
.create-section { display: flex; flex-direction: column; gap: 14px; }
.create-extra-directories { margin-top: 6px; }
.create-section + .create-section { padding-top: 22px; border-top: 1px solid var(--ui-border-muted); }
.create-section h3 { display: flex; align-items: center; gap: 9px; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.create-section h3 > span { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: color-mix(in srgb, var(--channel-accent) 18%, transparent); color: var(--channel-accent); font-size: 11px; }
/* Rarely changed settings fold away; the summary still shows the current value. */
.create-accordions { display: flex; flex-direction: column; gap: 8px; }
.create-advanced + .create-advanced { padding-top: 8px; }
.create-advanced { padding-top: 16px; border-top: 1px solid var(--ui-border-muted); }
.create-advanced > summary { display: flex; align-items: center; gap: 6px; min-height: 28px; list-style: none; color: var(--ui-text-muted); font-size: 12px; cursor: pointer; }
.create-advanced > summary::-webkit-details-marker { display: none; }
.create-advanced > summary:hover { color: var(--ui-text-highlighted); }
.create-advanced > summary small { color: var(--ui-text-dimmed); font-size: 11px; }
.create-advanced-icon { width: 14px; height: 14px; transition: transform .15s; }
.create-advanced[open] > summary { margin-bottom: 10px; }
.create-advanced[open] .create-advanced-icon { transform: rotate(90deg); }
.create-advanced-field { margin-top: 14px; }
.create-advanced-note { margin: 12px 0 0; color: var(--ui-text-dimmed); font-size: 11px; }
/* Machine-wide room defaults live in their own card below Advanced settings so users see they sit outside templates. */
.create-preferences { display: flex; flex-direction: column; gap: 14px; padding: 14px 16px; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-bg-elevated) 35%, transparent); }
.create-preferences-note { margin: 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 1.5; }
.create-preference-item { display: flex; flex-direction: column; gap: 4px; }
.create-preference-item + .create-preference-item { padding-top: 12px; border-top: 1px solid var(--ui-border-muted); }
.create-preference-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; min-height: 28px; }
.create-preference-title { color: var(--ui-text); font-size: 13px; }
.create-host-access { width: 280px; max-width: 100%; }
.create-host-access.is-locked { opacity: 0.5; }
.create-host-access button { padding: 0 8px; white-space: nowrap; }
.create-discussion:lang(en) :is(.create-drive .expert-card-modes, .create-host-access) button { flex-basis: auto; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.create-preference-help { color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.create-modes { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.create-mode { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border: 1px solid var(--channel-edge-control, var(--ui-border)); border-radius: 8px; text-align: left; background: color-mix(in srgb, var(--ui-bg-elevated) 35%, transparent); color: var(--ui-text-muted); }
.create-mode:hover { border-color: var(--ui-border-accented); }
.create-mode-copy { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.create-mode strong { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.create-mode small { font-size: 11px; line-height: 1.6; }
.create-mode > [class*="icon"] { flex-shrink: 0; width: 16px; height: 16px; margin-top: 2px; }
.create-mode::after { content: ""; flex-shrink: 0; width: 14px; height: 14px; margin-top: 3px; border: 1px solid var(--ui-border-accented); border-radius: 50%; }
.create-mode.is-selected { background: color-mix(in srgb, var(--channel-accent) 7%, var(--ui-bg)); }
.create-mode.is-selected > [class*="icon"] { color: var(--channel-accent); }
.create-mode.is-selected::after { border-color: var(--channel-accent); background: radial-gradient(circle, var(--channel-accent) 3px, transparent 3.5px); }
.create-experts { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(248px, 100%), 272px)); align-items: start; gap: 8px; }
.create-experts-empty { margin: 0; padding: 18px 12px; border: 1px dashed var(--ui-border); border-radius: 8px; text-align: center; color: var(--ui-text-muted); font-size: 12px; }
.create-host-hint { display: flex; align-items: center; gap: 5px; }
.create-host-hint > [class*="icon"] { flex-shrink: 0; width: 12px; height: 12px; color: light-dark(#9a6700, #e0b44a); }
.create-host { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.create-label { min-width: 64px; color: var(--ui-text-toned); font-size: 12px; }
.create-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.create-chips button { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 4px 12px; border: 1px solid var(--ui-border); border-radius: 999px; color: var(--ui-text-toned); font-size: 12px; }
.create-chips button:hover { border-color: var(--ui-border-accented); }
.create-chips button.is-selected { background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); }
.create-chips button [class*="icon"] { width: 13px; height: 13px; color: light-dark(#9a6700, #e0b44a); }
.create-summary-minutes { width: 150px; }
.create-hint { margin-top: -4px !important; }
.create-footer { flex-shrink: 0; padding: 14px 26px 16px; border-top: 1px solid var(--ui-border-muted); }
.create-footer-row { display: flex; align-items: center; gap: 8px; }
.create-footer-row:lang(en) > button[type="submit"] { flex: 0 1 14.5rem; min-width: 0; justify-content: center; white-space: normal; text-align: center; }
.create-footer-row:lang(en) > button:not([type="submit"]) { flex-shrink: 0; }
.create-summary { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.create-connect { display: flex; flex-direction: column; gap: 10px; max-height: 30dvh; overflow: auto; margin-bottom: 8px; padding: 12px; border: 1px solid color-mix(in srgb, #e0b44a 45%, transparent); border-radius: 8px; background: color-mix(in srgb, #e0b44a 8%, transparent); font-size: 12px; }
.create-connect p { display: flex; align-items: flex-start; gap: 8px; margin: 0; color: var(--ui-text-toned); line-height: 1.6; }
.create-connect p > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; margin-top: 3px; color: light-dark(#9a6700, #e0b44a); }
.create-connect-command { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; background: var(--ui-bg-elevated); }
.create-connect-command code { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.create-summary.is-blocked { display: flex; align-items: center; gap: 6px; color: light-dark(#9a6700, #e0b44a); font-weight: 600; }
.create-summary.is-blocked > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; }

@media (max-width: 600px) {
  .create-discussion { height: calc(100dvh - 130px); }
  /* A phone shows as much of the form as it can at once (user 2026-11-18, #4771): tighter spacing. The topic keeps its label on its own line like the other fields (user 2026-11-19, #5426). */
  .create-scroll { padding: 10px 14px 12px; gap: 12px !important; }
  .create-section { gap: 8px; }
  .create-section + .create-section { padding-top: 12px; }
  .create-project-field :deep([data-slot="description"]) { display: none; }
  .create-extra-directories { margin-top: 2px; }
  .create-section :deep(.roster-add) { gap: 4px 6px; }
  .create-section :deep(.roster-add-chips) { gap: 4px; }
  .create-experts-empty { padding: 8px 10px; }
  .create-advanced { padding-top: 8px; }
  .create-preferences { padding: 12px; gap: 10px; }
  .create-preference-item + .create-preference-item { padding-top: 10px; }
  .create-host-access { width: 100%; }
  .create-modes { grid-template-columns: 1fr; }
  .create-footer { padding: 8px 14px 10px; }
  .create-summary:not(.is-blocked) { display: none; }
  /* Three buttons do not fit a phone's width: Cancel gives way to the header's close button, and a blocker gets its own line. */
  .create-footer-row { flex-wrap: wrap; justify-content: flex-end; }
  .create-footer-row:lang(en) { display: grid; grid-template-columns: max-content minmax(0, 14.5rem); }
  .create-footer-row:lang(en) .create-summary.is-blocked { grid-column: 1 / -1; }
  .create-summary.is-blocked { flex-basis: 100%; white-space: normal; }
  .create-cancel { display: none; }
}
@media (max-width: 420px) {
  .create-footer-row:lang(en) > button[type="submit"].channel-primary-button { min-height: calc(2lh + 14px); }
}
</style>
