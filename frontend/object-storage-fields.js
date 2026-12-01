import { format_datetime } from "./timezone.js";
/**
 * The number settings of an account's cloud space (object storage), shared by the management panel's Storage page and
 * the account settings in the room website. Ranges follow `.dev/plans/附件对象存储/README.md`; the site checks them too.
 */
import { t } from "./i18n.js";

/**
 * The fields to show, in order.
 *
 * Args:
 *   attachment_limit_mib: the attachment limit, the most the threshold can be (a file over it cannot be a plain attachment).
 * Returns:
 *   [{ key, label, help, min, max, fallback, invalid }], `fallback` being the value shown when the site sends none.
 */
export function object_storage_fields(attachment_limit_mib = 50) {
  const limit = Math.max(1, Number(attachment_limit_mib) || 50);
  return [
    { key: "retention_days", label: t("保留天数"), min: 1, max: 90, fallback: 7,
      help: t("随消息发送的大附件从上传完成起计算保留天数。可设 1 到 90 天，默认 7 天，不影响云盘文件。"),
      invalid: t("保留天数须为 1 到 90 的整数") },
    { key: "quota_mib", label: t("空间上限（MiB）"), min: 1, max: 1048576, fallback: 10240,
      help: t("本账号云空间最多存放的总大小，默认 10240（10 GiB）；用满后新的大文件上传会被拒绝，需要先删除旧文件。"),
      invalid: t("空间上限须为 1 到 1048576 的整数") },
    { key: "object_threshold_mib", label: t("走云空间的门槛（MiB）"), min: 1, max: limit, fallback: Math.min(20, limit),
      help: t("大于这个大小的附件存入云空间，其余仍作普通附件保存在电脑上；最大为单个附件上限 {limit} MiB。", { limit }),
      invalid: t("门槛须为 1 到 {limit} 的整数", { limit }) },
  ];
}

/**
 * What to ask before a setting is saved, or "" to save it at once: making the retention shorter expires the temporary
 * files already older than the new number of days, which the next sweep deletes for good (user 2026-11-29, #16929).
 *
 * Args:
 *   field: one of object_storage_fields. value: the new value. saved: the value saved before (none: nothing to ask).
 */
export function setting_change_warning(field, value, saved) {
  if (field.key !== "retention_days" || !Number.isInteger(saved) || value >= saved) return "";
  return t("上传已超过 {days} 天的临时文件会立即过期，并在下次清理时删除，不能恢复。确认把保留天数从 {from} 天改为 {days} 天？", { days: value, from: saved });
}

/**
 * Delete the chosen cloud space files one by one, as the site takes one ID per request, and add up what went.
 *
 * Args:
 *   ids: attachment IDs. remove: async (id) => { cleared: [...], freed_bytes }, one deletion.
 * Returns:
 *   { cleared, trashed, freed_bytes } over all (`trashed` went to the recycle bin and freed nothing yet); a failure
 *   stops there after the files already deleted are counted.
 */
export async function delete_cloud_files(ids, remove) {
  // A drive file goes to the recycle bin (`trashed`); a room attachment or transfer copy is gone at once (`cleared`).
  const total = { cleared: [], trashed: [], freed_bytes: 0 };
  for (const id of ids) {
    try {
      const result = await remove(id);
      total.cleared.push(...(result.cleared || []));
      total.trashed.push(...(result.trashed || []));
      total.freed_bytes += Number(result.freed_bytes) || 0;
    } catch (failure) {
      if (!total.cleared.length && !total.trashed.length) throw failure;
      // What was deleted stays shown as deleted; the rest is reported.
      return { ...total, error: failure.message };
    }
  }
  return total;
}

/**
 * Whether the file page shows the account's cloud space: only with the cloud space set up, and only to the account's
 * administrator (on the computer itself or signed in), as listing it needs that identity.
 */
export function cloud_space_visible(view) {
  return Boolean(view?.object_storage && (view.admin?.local || view.admin?.logged_in));
}

/**
 * What to tell after deleting cloud space files: those moved to the recycle bin can be restored for 30 days and free no
 * space yet; only those deleted for good free space, so only they report it.
 *
 * Args:
 *   result: { cleared, trashed, freed_bytes } from `delete_cloud_files`. format: bytes → text (storage-format.js).
 * Returns:
 *   The messages, in order.
 */
export function cloud_delete_notices(result, format) {
  const notices = [];
  if (result.trashed?.length) notices.push(t("已移到回收站，30 天内可还原"));
  if (result.cleared?.length) notices.push(t("已释放 {size}", { size: format(Number(result.freed_bytes) || 0) }));
  return notices;
}

// A permanent deletion repeats at most this often, so a site that stops making progress cannot keep the page asking.
const PURGE_MAX_ROUNDS = 1000;

/**
 * Delete for good in rounds: the site deletes a small batch per request (it frees the storage without holding the
 * database, and a relayed request must answer within seconds) and says how many are `remaining`; the same request is
 * made again until none are.
 *
 * Args:
 *   request: async () => { cleared, freed_bytes, remaining }, one round. progress: share → void.
 * Returns:
 *   { cleared, freed_bytes } over all rounds. Rejects when a round deletes nothing while some remain.
 */
export async function purge_in_batches(request, progress = () => {}) {
  const total = { cleared: [], freed_bytes: 0 };
  for (let round = 0; round < PURGE_MAX_ROUNDS; round += 1) {
    const answer = await request();
    total.cleared.push(...(answer.cleared || []));
    total.freed_bytes += Number(answer.freed_bytes) || 0;
    const remaining = Math.max(0, Number(answer.remaining) || 0);
    progress(total.cleared.length / Math.max(1, total.cleared.length + remaining));
    if (!remaining) return total;
    if (!answer.cleared?.length) throw new Error(t("云空间暂时删不掉剩下的 {count} 个文件，请稍后重试", { count: remaining }));
  }
  throw new Error(t("云空间暂时删不掉剩下的文件，请稍后重试"));
}

/** The storage kinds a cloud space can use, in the order the switch shows them. */
export function object_storage_providers() {
  return [
    { value: "resource_center", label: t("资源中心") },
    { value: "s3", label: t("兼容 S3 的存储") },
  ];
}

/** The storage kind of a settings answer; a configuration saved before S3 existed is the resource center. */
export function object_storage_provider(settings) {
  return settings?.provider === "s3" ? "s3" : "resource_center";
}

/**
 * Whether the saved key belongs to what the form shows: same kind and same address (a key is bound to its address).
 *
 * Args:
 *   settings: the site's settings answer. provider: the kind chosen in the form. base_url: the address in the form.
 */
export function object_storage_key_saved(settings, provider, base_url) {
  return Boolean(settings?.api_key_ref) && object_storage_provider(settings) === provider
    && String(base_url || "").trim().replace(/\/+$/, "") === settings.base_url;
}

/**
 * The request that saves an S3 connection. The keys are never sent back by the site, so both left empty keep the saved
 * pair, which only works while the address stays the one they were saved for.
 *
 * Args:
 *   form: { base_url, region, bucket, access_key, secret_key } as entered. settings: the site's settings answer.
 * Returns:
 *   The payload for the settings endpoint. Throws an Error with a message to show when the form is incomplete.
 */
export function s3_connection_payload(form, settings) {
  const base_url = String(form.base_url || "").trim().replace(/\/+$/, "");
  const region = String(form.region || "").trim(), bucket = String(form.bucket || "").trim();
  const access_key = String(form.access_key || "").trim(), secret_key = String(form.secret_key || "");
  if (!/^https:\/\/[^/]/i.test(base_url)) throw new Error(t("兼容 S3 的存储须填写 https:// 开头的服务地址"));
  if (!bucket) throw new Error(t("请填写存储桶"));
  const payload = { provider: "s3", base_url, bucket, ...(region ? { region } : {}) };
  if (access_key || secret_key.trim()) {
    if (!access_key || !secret_key.trim()) throw new Error(t("请同时填写 Access Key 和 Secret Key"));
    return { ...payload, access_key, secret_key };
  }
  if (!object_storage_key_saved(settings, "s3", base_url)) throw new Error(t("请填写 Access Key 和 Secret Key"));
  return { ...payload, api_key_ref: settings.api_key_ref };
}

// Short-lived certificates (such as Let's Encrypt IP certificates, about 6 days) renew with about 2 days left; below
// that, renewal has probably failed.
const CERTIFICATE_WARN_MS = 2 * 24 * 3600 * 1000;

/**
 * What to tell after a successful connection test: an S3 test answers when the server's HTTPS certificate expires.
 *
 * Args:
 *   result: the test answer, `certificate_expires_at` an ISO 8601 time or absent. now: the current time in ms.
 * Returns:
 *   { level, message } for `notify`.
 */
export function connection_test_notice(result, now = Date.now()) {
  const expires = Date.parse(result?.certificate_expires_at || "");
  if (!Number.isFinite(expires)) return { level: "info", message: t("连接成功") };
  const time = format_datetime(expires);
  if (expires - now < CERTIFICATE_WARN_MS) {
    const hours = Math.max(0, Math.floor((expires - now) / 3600000));
    return { level: "warning", message: t("连接成功，但证书将于 {time} 到期（约剩 {hours} 小时），请检查服务器的自动续期", { time, hours }) };
  }
  return { level: "info", message: t("连接成功，证书有效期至 {time}", { time }) };
}

/** The values to edit for `fields`, read from a settings answer of the site. */
export function object_storage_values(fields, settings) {
  return Object.fromEntries(fields.map(field => [field.key, Number.isInteger(settings?.[field.key]) ? settings[field.key] : field.fallback]));
}
