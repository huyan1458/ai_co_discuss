<script setup>
import { computed, ref } from "vue";
import { model_vendor } from "../runner/adapters/profiles.mjs";
import { t, locale } from "./i18n.js";
import { failure_class_label, format_duration } from "./analytics-state.js";

const props = defineProps({ report: Object, basis: String });
defineEmits(["open-room"]);
const sort = ref("tokens");
const direction = ref(-1);
const expanded = ref(null);
const columns = computed(() => [
  ["title", t("房间")], ["composition", t("模型构成")], ["tokens", t("折算 token · 覆盖率")],
  ["seconds", t("运行时长")], ["first_rate", t("一次交付率")],
  ["intervention", t("用户介入率")], ["waste_rate", t("浪费占比")],
]);
const rows = computed(() => [...(props.report?.room_performance || [])].sort((a, b) => {
  const key = sort.value;
  if (key === "title") return direction.value * a.title.localeCompare(b.title);
  if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null);
  return direction.value * (a[key] - b[key]);
}));
const hues = { Anthropic: 24, Google: 218, OpenAI: 164, DeepSeek: 271 };
const percent = value => value == null ? "—" : (value * 100).toFixed(1) + "%";
const number = value => Math.round(value).toLocaleString(locale);
const weak = row => (row.coverage || 0) < .8;
function change_sort(key) {
  direction.value = sort.value === key ? -direction.value : key === "title" ? 1 : -1;
  sort.value = key;
}
function segments(room) {
  const models = [...room.models].sort((a, b) => model_vendor(a.model).localeCompare(model_vendor(b.model)) || a.model.localeCompare(b.model));
  return models.map(model => {
    const vendor = model_vendor(model.model);
    const siblings = models.filter(item => model_vendor(item.model) === vendor);
    const light = 40 + 32 * siblings.indexOf(model) / Math.max(1, siblings.length - 1);
    return { model, vendor: vendor || t("未知厂商"), color: hues[vendor] != null ? `hsl(${hues[vendor]} 53% ${light}%)` : `hsl(0 0% ${light}%)` };
  });
}
function breakdown(raw) {
  return t("输入 {input} · 缓存读 {read} · 缓存写 {write} · 输出 {output}", {
    input: number(raw.input || 0), read: number(raw.cache_read || 0), write: number(raw.cache_write || 0), output: number(raw.output || 0),
  });
}
function alert_rate(row, key) {
  if (row.runs < 10 || row.previous[key] == null || row[key] == null) return false;
  if (key === "waste_rate" && weak(row)) return false;
  const loss = value => key === "first_rate" ? 1 - value : value;
  const rate = loss(row[key]), before = loss(row.previous[key]);
  return rate >= before + .1 - 1e-12 || (before > 0 && rate >= .05 && rate >= before * 2 - 1e-12);
}
function cell(row, key) {
  if (key === "tokens") return number(row.tokens) + " · " + percent(row.coverage);
  if (key === "seconds") return format_duration(row.seconds);
  return percent(row[key]);
}
</script>

<template>
<section class="room-metrics">
  <p class="note"><template v-if="report?.token_weights">{{ t("仅含现存房间。折算权重：输入 ×{input}、缓存读 ×{cache_read}、缓存写 ×{cache_write}、输出 ×{output}。", report.token_weights) }}</template><template v-else>{{ t("只含现存房间。") }}</template></p>
  <div class="room-list">
    <div class="room-grid labels">
      <template v-for="[key,label] in columns" :key="key">
        <span v-if="key === 'composition'">{{ label }}</span>
        <button v-else :class="{extra: !['title','waste_rate'].includes(key)}" @click="change_sort(key)">
          {{ label }}{{ sort === key ? (direction > 0 ? ' ↑' : ' ↓') : '' }}
        </button>
      </template>
    </div>
    <p v-if="!rows.length">{{ report?.room_performance ? t("本期没有房间运行记录") : t("正在加载统计…") }}</p>
    <template v-for="row in rows" :key="row.room_id">
      <div class="room-grid">
        <div class="room-name"><button class="chevron" :aria-label="t('展开房间明细')" :aria-expanded="expanded === row.room_id" @click="expanded = expanded === row.room_id ? null : row.room_id">{{ expanded === row.room_id ? '▾' : '▸' }}</button>
          <button class="name" :title="row.title" @click="$emit('open-room',row.room_id)">{{ row.title }}<small>{{ row.folder || t("未分组") }}</small></button>
        </div>
        <div class="bar" :class="{muted: basis === 'token_share' && weak(row)}">
          <span v-for="s in segments(row)" :key="s.model.model" :style="{width: (100 * (s.model[basis] || 0)) + '%', background: s.color}" :title="[s.vendor,s.model.model || t('未知模型'),percent(s.model[basis]),breakdown(s.model.raw)].join(' · ')"></span>
        </div>
        <span v-for="[key] in columns.slice(2)" :key="key" :class="{extra:key !== 'waste_rate', muted:['tokens','waste_rate'].includes(key) && weak(row), alert:alert_rate(row,key)}" :title="key === 'tokens' ? breakdown(row.raw) : undefined">{{ cell(row,key) }}</span>
      </div>
      <div v-if="expanded === row.room_id" class="detail">
        <p v-if="weak(row) || row.models.some(weak)">{{ report.range.from < "2026-11-27"
          ? t("用量覆盖低于 80%，缺记录的运行多在 0.5.43 之前。")
          : t("下列覆盖率低的模型没有上报部分运行的用量。") }}</p>
        <div class="mobile-metrics"><span v-for="[key,label] in columns.slice(2,-1)" :key="key" :class="{alert:alert_rate(row,key),muted:key === 'tokens' && weak(row)}">{{ label }} {{ cell(row,key) }}</span></div>
        <div class="model-scroll"><table><thead><tr><th v-for="label in [t('模型'),t('运行次数'),t('用量覆盖率'),t('token 份额'),t('时长份额'),t('一次交付率'),t('交付耗时 P50 / P90'),t('浪费偏离'),t('失败类型')]" :key="label">{{ label }}</th></tr></thead>
          <tbody><tr v-for="s in segments(row)" :key="s.model.model">
            <td><i :style="{background:s.color}"></i>{{ s.model.model || t("未知模型") }}</td><td>{{ s.model.runs }}</td><td>{{ percent(s.model.coverage) }}</td><td :class="{muted:weak(row) || weak(s.model)}" :title="breakdown(s.model.raw)">{{ percent(s.model.token_share) }}</td>
            <td>{{ percent(s.model.time_share) }}</td><td>{{ percent(s.model.first_rate) }}</td>
            <td>{{ s.model.p50 == null ? '—' : format_duration(s.model.p50) + ' / ' + format_duration(s.model.p90) }}</td>
            <td :class="{muted:weak(row) || weak(s.model),alert:!weak(row) && !weak(s.model) && s.model.runs >= 10 && s.model.waste_skew > 2}">{{ s.model.waste_skew?.toFixed(2) ?? '—' }}</td>
            <td>{{ Object.entries(s.model.failures).map(([k,n]) => (k === "unknown" ? t("未分类") : failure_class_label(k)) + ' ×' + n).join(' · ') || '—' }}</td>
          </tr><tr><th>{{ t("主持人开销") }}</th><td>{{ row.host.runs }}</td><td></td><td :class="{muted:weak(row)}">{{ percent(row.host.token_share) }}</td><td>{{ percent(row.host.time_share) }}</td><td colspan="4"></td></tr></tbody>
        </table></div>
      </div>
    </template>
  </div>
</section>
</template>

<style scoped>
.room-metrics{min-width:0;font-size:12px}.room-name,.bar{display:flex;align-items:center}
p,small,.labels{color:var(--ui-text-muted)}p{margin:5px 0 9px}
.room-grid{display:grid;grid-template-columns:minmax(85px,1.45fr) minmax(50px,.85fr) minmax(100px,1.3fr) repeat(4,minmax(50px,.78fr));align-items:center;gap:8px;padding:6px 3px;border-bottom:1px solid var(--ui-border-muted);font-variant-numeric:tabular-nums}
.labels{position:sticky;top:0;background:var(--ui-bg);z-index:1;min-height:34px}.labels button{text-align:left}button{cursor:pointer}.name{text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.name:hover{text-decoration:underline}.chevron{padding:6px}.name small{display:block;overflow:hidden;text-overflow:ellipsis}
.bar{height:10px;border-radius:3px;overflow:hidden;background:var(--ui-bg-accented)}.bar span{height:100%}.muted{color:var(--ui-text-muted)}.bar.muted{filter:grayscale(1);opacity:.6}.alert{color:var(--ui-error);font-weight:650}.detail{padding:8px;background:var(--ui-bg-muted)}.model-scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:11px}th,td{text-align:left;padding:5px;white-space:nowrap}td i{display:inline-block;width:8px;height:8px;margin-right:5px;border-radius:50%}.mobile-metrics{display:none}
@media(max-width:760px){.room-grid{grid-template-columns:minmax(0,1.45fr) minmax(45px,1fr) 64px}.extra{display:none}.mobile-metrics{display:flex;gap:5px 12px;flex-wrap:wrap;margin-bottom:5px}}
.room-metrics:lang(en) { container-type: inline-size; }
.labels:lang(en) > * { min-width: 0; overflow-wrap: anywhere; }
@container (max-width: 500px) {
  .room-grid:lang(en) { grid-template-columns: minmax(0, 1.45fr) minmax(45px, 1fr) 64px; }
  .room-grid:lang(en) .extra { display: none; }
  .mobile-metrics:lang(en) { display: flex; gap: 5px 12px; flex-wrap: wrap; margin-bottom: 5px; }
}
</style>
