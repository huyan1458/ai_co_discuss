/**
 * Workflow categories (#24780, #24787, #25158): one fixed, single-level list kept in the main SKILL.md's `metadata.category`.
 * A missing or unknown value shows under 未分类 and is kept as written until the user picks another category.
 * A project workflow belongs to one project, so it is not sorted by category: it shows under 项目 (user #25439), by
 * default the last group (user #25821).
 * The 工作流 page's list, the editor, the new-room panel and the blank room all group by this one list.
 */
import { t } from "./i18n.js";
import { workflow_key } from "./workflow-library.js";

export const OTHER_CATEGORY = "other";
export const PROJECT_CATEGORY = "project";
// Work comes first, entertainment after it (user #25434); 未分类 only collects old values, and 项目 is the last group (#25821).
const CATEGORY_IDS = ["development", "office", "business", "design-2d", "design-3d", "video", "writing", "entertainment", OTHER_CATEGORY, PROJECT_CATEGORY];

/**
 * The categories in display order, each `{ id, label }` in the page's language (#25158). `order` is the order saved from
 * the 工作流 page (`create_preferences.workflow_category_order`); categories it leaves out follow in the default order.
 */
export function workflow_categories(order = []) {
  const labels = { project: t("项目"), development: t("开发"), entertainment: t("娱乐"), office: t("办公"), business: t("商业"), "design-2d": t("二维设计"),
    "design-3d": t("三维设计"), video: t("剪辑"), writing: t("创作"), other: t("未分类") };
  const saved = (Array.isArray(order) ? order : []).filter((id) => CATEGORY_IDS.includes(id));
  return [...new Set([...saved, ...CATEGORY_IDS])].map((id) => ({ id, label: labels[id] }));
}

/** The category a workflow shows under: 项目 for a project workflow, its own when known, else 未分类. */
export function category_of(item) {
  if (item?.scope === PROJECT_CATEGORY) return PROJECT_CATEGORY;
  const value = typeof item?.category === "string" ? item.category.trim() : "";
  return CATEGORY_IDS.includes(value) ? value : OTHER_CATEGORY;
}

/** Workflows grouped by category in display order, `[{ id, label, items }]`; empty categories are left out. */
export function group_by_category(items, order = []) {
  return workflow_categories(order).map((category) => ({ ...category, items: items.filter((item) => category_of(item) === category.id) }))
    .filter((group) => group.items.length);
}

/** Whether a workflow can be started now: not paused, readable, and every card's software set up here. */
export function workflow_startable(item) {
  return Boolean(item) && !item.disabled && !item.error && !item.unavailable?.length;
}

/**
 * The workflows a picker offers: startable ones, project workflows first, one per key. Each carries `source`, set when
 * another candidate has the same name or ID so the two can be told apart (全局, or the project's name).
 */
export function picker_candidates(items) {
  const seen = new Set();
  const list = items.filter((item) => workflow_startable(item) && !seen.has(workflow_key(item)) && seen.add(workflow_key(item)));
  return list.map((item) => {
    const twin = list.some((other) => other !== item && (other.id === item.id || other.label === item.label));
    return { ...item, source: twin ? (item.scope === "project" ? item.project_name || t("项目") : t("全局")) : "" };
  });
}
