import { t } from "./i18n.js";

/** Show the admission state on the source card without changing its source or workflow actions. */
export function experience_with_admission(item, admissions) {
  const job = admissions.find(row => row.id === (item.admission_id || item.id));
  return job ? { ...item, admission: job, status: job.status, entry_id: job.proposal?.merge_into || job.entry_id } : item;
}

export function experience_status(status) {
  switch (status) {
    case "checking": return t("检查中");
    case "conflict": return t("有冲突");
    case "failed": return t("检查失败");
    case "effective": return t("已生效");
    case "unreviewed": return t("未经整理");
    case "refining": return t("深化中");
    case "accepted": return t("已采纳");
    case "edited": return t("改后采纳");
    case "dismissed": return t("已忽略");
    case "expired": return t("已过期");
    default: return t("待确认");
  }
}
