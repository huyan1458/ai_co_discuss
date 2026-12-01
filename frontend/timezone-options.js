import { timezone_offset, valid_timezone } from "./timezone-runtime.js";

const ZONES = [
  ["Pacific/Honolulu", "檀香山", "Honolulu"],
  ["America/Anchorage", "安克雷奇", "Anchorage"],
  ["America/Los_Angeles", "洛杉矶", "Los Angeles"],
  ["America/Vancouver", "温哥华", "Vancouver"],
  ["America/Denver", "丹佛", "Denver"],
  ["America/Phoenix", "菲尼克斯", "Phoenix"],
  ["America/Chicago", "芝加哥", "Chicago"],
  ["America/Mexico_City", "墨西哥城", "Mexico City"],
  ["America/New_York", "纽约", "New York"],
  ["America/Toronto", "多伦多", "Toronto"],
  ["America/Bogota", "波哥大", "Bogotá"],
  ["America/Halifax", "哈利法克斯", "Halifax"],
  ["America/Sao_Paulo", "圣保罗", "São Paulo"],
  ["America/Argentina/Buenos_Aires", "布宜诺斯艾利斯", "Buenos Aires", "America/Buenos_Aires"],
  ["Atlantic/Azores", "亚速尔群岛", "Azores"],
  ["UTC", "协调世界时", "Coordinated Universal Time", "Etc/UTC Etc/GMT GMT"],
  ["Europe/London", "伦敦", "London"],
  ["Europe/Paris", "巴黎", "Paris"],
  ["Europe/Berlin", "柏林", "Berlin"],
  ["Europe/Helsinki", "赫尔辛基", "Helsinki"],
  ["Africa/Cairo", "开罗", "Cairo"],
  ["Africa/Johannesburg", "约翰内斯堡", "Johannesburg"],
  ["Europe/Moscow", "莫斯科", "Moscow"],
  ["Africa/Nairobi", "内罗毕", "Nairobi"],
  ["Asia/Tehran", "德黑兰", "Tehran"],
  ["Asia/Dubai", "迪拜", "Dubai"],
  ["Asia/Karachi", "卡拉奇", "Karachi"],
  ["Asia/Kolkata", "加尔各答", "Kolkata", "Asia/Calcutta Calcutta"],
  ["Asia/Dhaka", "达卡", "Dhaka", "Asia/Dacca"],
  ["Asia/Bangkok", "曼谷", "Bangkok"],
  ["Asia/Shanghai", "北京、上海", "Beijing, Shanghai", "北京时间 中国标准时间 China Standard Time PRC Asia/Chongqing Asia/Chungking Asia/Harbin"],
  ["Asia/Hong_Kong", "香港", "Hong Kong", "Hongkong"],
  ["Asia/Taipei", "台北", "Taipei", "臺北"],
  ["Asia/Singapore", "新加坡", "Singapore"],
  ["Asia/Tokyo", "东京", "Tokyo", "Japan"],
  ["Asia/Seoul", "首尔", "Seoul", "ROK"],
  ["Australia/Adelaide", "阿德莱德", "Adelaide"],
  ["Australia/Sydney", "悉尼", "Sydney"],
  ["Pacific/Auckland", "奥克兰", "Auckland"],
];

// A menu value distinct from the empty string persisted for follow-system.
export const FOLLOW_SYSTEM = "follow-system";
export const TIMEZONE_FILTER_FIELDS = ["label", "zone", "english", "chinese", "aliases", "offset"];

const zones_by_id = new Map(ZONES.map((entry) => [entry[0], entry]));
const zones_by_alias = new Map(ZONES.flatMap((entry) =>
  (entry[3] || "").split(" ").filter(Boolean).map((alias) => [alias.toLowerCase(), entry])));

function zone_option(value, zone, now, language) {
  const [id = zone, chinese, city_en, aliases = ""] =
    zones_by_id.get(zone) || zones_by_alias.get(zone.toLowerCase()) || [];
  const english = city_en || zone.split("/").at(-1).replaceAll("_", " ");
  const city = language === "zh-CN" ? chinese || english : english;
  const offset = timezone_offset(now, zone);
  return { value, zone, city, offset, label: `${offset} · ${city}`, english, chinese: chinese || english, aliases: `${id} ${aliases}` };
}

function offset_minutes(offset) {
  const match = /^GMT([+-])(\d+)(?::(\d+))?$/.exec(offset);
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] || 0)) : 0;
}

/** Build the system row and the curated menu, retaining any valid saved value verbatim. */
export function timezone_options(system, saved, now, language) {
  const zones = ZONES.map(([zone]) => zone).filter(valid_timezone);
  if (valid_timezone(saved) && !zones.includes(saved)) zones.push(saved);
  const options = zones.map((zone) => zone_option(zone, zone, now, language));
  options.sort((left, right) => offset_minutes(left.offset) - offset_minutes(right.offset));
  return [zone_option(FOLLOW_SYSTEM, valid_timezone(system) || "UTC", now, language), options];
}
