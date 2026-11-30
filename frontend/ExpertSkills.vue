<script>
const cached_skills = new Map();
</script>

<script setup>
/**
 * 技能: an expert's skills (user 2026-11-22), shown under its definition in the workflow's 专家配置 and on a panel
 * preset's card. `source` names the expert to the local service: `{ workflow, card }` for a saved folder card, or
 * `{ preset }`. Files are read and written one at a time through the service (`skills`, `skill-write`, `skill-delete`,
 * `skill-remove`), never through the workflow's save; each write names the digest it read, and a file the expert
 * changed meanwhile is refused with a reload offered instead of overwriting it. Deleting asks a second click.
 * The files show in the shared SkillFiles view (user 2026-11-24): the top lists the skills as folders with their
 * descriptions; a file is created in any folder inside a skill.
 */
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import SkillFiles from "./SkillFiles.vue";
import { t } from "./i18n.js";

const props = defineProps({
  source: { type: Object, required: true },
  // Why the skills cannot be read yet (e.g. the workflow is not saved); empty when they can.
  blocked: { type: String, default: "" },
});
const { view, bridge } = inject("discussion");
const SKILL_NAME = /^(?=.{1,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

const skills = ref([]), loading = ref(false), failure = ref(""), changed = ref([]);
const location = ref("");
const adding = ref(false), new_name = ref(""), new_description = ref("");
const key = computed(() => JSON.stringify([cache_scope(view.value), props.source]));
const files = computed(() => skills.value.flatMap((skill) => skill.files));
const notes = computed(() => Object.fromEntries(skills.value.map((skill) => [skill.name, skill.description])));
const reads = create_latest_guard();
const edits = new Map();
let generation = 0;
onBeforeUnmount(() => { generation++; reads.invalidate_all(); });

function request(action, source, input = {}) {
  return bridge.local_request("workflows", { action, ...source, ...input });
}

function target() {
  return { key: key.value, source: { ...props.source }, generation };
}
const active = (context) => context.generation === generation && context.key === key.value && !props.blocked;

/** Remember the exact list revision the editor started with, even if a refresh changes the visible index. */
function bind_editor(event) {
  if (!event.target.matches("textarea.skill-files-source")) return;
  const path = location.value, file = files.value.find((entry) => entry.path === path);
  if (!file) return;
  const existing = edits.get(path);
  if (!existing) edits.set(path, { ...target(), path, digest: file.digest, rev: event.type === "input" ? 1 : 0 });
  else if (event.type === "input") existing.rev += 1;
}

/** Refresh the current source without destroying a warm list on failure. */
async function load(reset_paths = []) {
  if (props.blocked) return;
  const context = target(), token = reads.next(context.key);
  const paths = Array.isArray(reset_paths) ? [...reset_paths] : [];
  const current = () => active(context) && reads.is_current(token, context.key);
  loading.value = true;
  try {
    const result = await request("skills", context.source);
    if (!current()) return;
    cached_skills.set(context.key, result.skills);
    skills.value = result.skills;
    failure.value = "";
    if (paths.length) {
      const cleared = new Set(paths);
      for (const path of cleared) edits.delete(path);
      changed.value = changed.value.filter((path) => !cleared.has(path));
    }
  } catch (error) {
    if (current() && !cached_skills.has(context.key)) failure.value = error.message;
  } finally {
    if (current()) loading.value = false;
  }
}

/** A successful write invalidates any read that could have started before it. */
async function write(context, action, input) {
  if (!active(context)) return null;
  let result;
  try { result = await request(action, context.source, input); }
  catch (error) {
    if (active(context)) {
      if (error.code === "skill_changed" && input.path && !changed.value.includes(input.path)) {
        changed.value = [...changed.value, input.path];
      }
      bridge.notify(error.code === "skill_changed" ? "warning" : "error", error.message);
    }
    throw error;
  }
  reads.invalidate(context.key);
  if (active(context)) await load();
  else if (context.key === key.value && !props.blocked) await load();
  else cached_skills.delete(context.key);
  return active(context) ? result || true : null;
}

async function save(path, text) {
  const file = files.value.find((entry) => entry.path === path);
  const edit = edits.get(path) || (file ? { ...target(), path, digest: file.digest, rev: 0 } : null);
  if (!edit || !active(edit)) return;
  const saved_rev = edit.rev;
  const written = await write(edit, "skill-write", { path: edit.path, text, digest: edit.digest || "" });
  if (written) {
    const latest = edits.get(path);
    if (latest && latest.rev !== saved_rev) {
      if (typeof written.digest === "string") latest.digest = written.digest;
    } else edits.delete(path);
    changed.value = changed.value.filter((item) => item !== path);
    bridge.notify("info", t("已保存 {value1}", { value1: path }));
  }
}

async function remove(entry) {
  const context = target();
  if (entry.directory) {
    if (await write(context, "skill-remove", { skill: entry.path })) {
      const prefix = `${entry.path}/`;
      for (const path of [...edits.keys()]) if (path.startsWith(prefix)) edits.delete(path);
      changed.value = changed.value.filter((item) => !item.startsWith(prefix));
      bridge.notify("info", t("已删除技能 {value1}，原来的文件夹已移到服务目录的 backups 下", { value1: entry.path }));
    }
  } else if (await write(context, "skill-delete", { path: entry.path, digest: entry.digest })) {
    edits.delete(entry.path);
    changed.value = changed.value.filter((item) => item !== entry.path);
  }
}

async function create(folder, name) {
  const path = `${folder}/${name}`;
  return await write(target(), "skill-write", { path, text: "", digest: "" }) ? path : "";
}

/** A new skill starts as its SKILL.md with the front matter Agent Skills reads. */
async function add_skill() {
  const name = new_name.value.trim(), description = new_description.value.trim().replace(/\s*\n\s*/g, " ");
  if (!SKILL_NAME.test(name)) return bridge.notify("warning", t("技能名只能用小写英文和数字，可用单个连字符连接，1—40 位"));
  if (!description) return bridge.notify("warning", t("请写一句描述：这条技能管什么"));
  const path = `${name}/SKILL.md`;
  try {
    if (!await write(target(), "skill-write", { path, text: `---\nname: ${name}\ndescription: ${description}\n---\n`, digest: "" })) return;
    adding.value = false; new_name.value = ""; new_description.value = "";
    location.value = path;
  } catch { /* The write already reported the failure. */ }
}

watch([key, () => props.blocked], ([next_key]) => {
  generation++;
  reads.invalidate_all();
  edits.clear();
  location.value = ""; loading.value = false; failure.value = ""; changed.value = [];
  adding.value = false; new_name.value = ""; new_description.value = "";
  skills.value = props.blocked ? [] : cached_skills.get(next_key) || [];
  load();
}, { immediate: true, flush: "sync" });
</script>

<template>
  <section class="expert-skills" :aria-label="t('技能')">
    <header class="expert-skills-head">
      <span>{{ t("这位专家自己读写的知识；这里的修改直接写入，不需要保存工作流") }}</span>
      <UButton v-if="!blocked" icon="i-lucide-refresh-cw" size="xs" color="neutral" variant="ghost" :loading="loading" :aria-label="t('重新载入技能')" :title="t('重新载入技能')" @click="load()" />
      <UButton v-if="!blocked" :label="t('新建技能')" icon="i-lucide-plus" size="xs" color="neutral" variant="soft" @click="adding = !adding" />
    </header>
    <p v-if="blocked" class="expert-skills-note">{{ blocked }}</p>
    <template v-else>
      <p v-if="failure" class="expert-skills-note is-error">{{ failure }}</p>
      <p v-if="changed.length" class="expert-skills-note is-warning">{{ t("专家刚改过技能，你看到的不是最新内容。") }}
        <UButton :label="t('重新载入')" size="xs" color="warning" variant="soft" @click="load(changed)" /></p>
      <form v-if="adding" class="expert-skills-form" @submit.prevent="add_skill">
        <UInput v-model="new_name" size="sm" :placeholder="t('技能名，如 cold-survival')" :aria-label="t('技能名')" />
        <UInput v-model="new_description" size="sm" class="expert-skills-grow" :placeholder="t('一句描述：这条技能管什么')" :aria-label="t('技能描述')" />
        <UButton type="submit" :label="t('创建')" size="sm" />
      </form>
      <p v-if="!loading && !failure && !skills.length" class="expert-skills-note">{{ t("还没有技能。") }}</p>
      <SkillFiles v-else :key="key" v-model:location="location" class="expert-skills-files" @focusin="bind_editor" @input="bind_editor" :files="files" :folders="skills.map((skill) => skill.name)" :notes="notes" :root-label="t('技能')"
        :save="save" :remove="remove" :removable="(entry) => !entry.directory || !entry.path.includes('/')" :create="create" :can-create="(folder) => Boolean(folder)" />
    </template>
  </section>
</template>

<style scoped>
/* Fills its parent's height: the header and notes on top, then the files. */
.expert-skills { display: flex; flex-direction: column; gap: 8px; height: 100%; min-height: 0; }
.expert-skills-head { display: flex; align-items: center; gap: 6px; }
.expert-skills-head > span { flex: 1; min-width: 0; font-size: 12px; color: var(--ui-text-dimmed); }
.expert-skills-note { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.expert-skills-note.is-error { color: var(--ui-error, #e5484d); }
.expert-skills-note.is-warning { color: var(--ui-warning, #e0a33a); }
.expert-skills-form { display: flex; align-items: center; gap: 6px; }
.expert-skills-grow { flex: 1; min-width: 0; }
.expert-skills-files { flex: 1; }
</style>
