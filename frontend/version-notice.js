import { t } from "./i18n.js";

/**
 * Compare two product versions part by part as numbers (0.5.10 is newer than 0.5.9).
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative when left is older, positive when newer, 0 when equal.
 */
export function compare_versions(left, right) {
  const parts = (value) => String(value).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

/**
 * The reminder shown when a self-hosted site and the connected computer run different versions.
 *
 * @param {string} site_version The version this page was built with.
 * @param {string} computer_version The connected computer's version; empty when unknown.
 * @returns {string} The reminder, or "" when the versions match or either one is unknown.
 */
export function version_mismatch_notice(site_version, computer_version) {
  if (!site_version || !computer_version) return "";
  const order = compare_versions(site_version, computer_version);
  if (order < 0) return t("站点版本 {site} 低于电脑 {computer}，请按部署文档更新站点", { site: site_version, computer: computer_version });
  if (order > 0) return t("电脑上的共议 {computer} 低于站点 {site}，请更新电脑上的共议", { site: site_version, computer: computer_version });
  return "";
}
