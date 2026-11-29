import { t } from "./i18n.js";

/**
 * Feedback sent from this browser to the developers (the official share site's `/api/feedback`, see web/app.js
 * send_feedback). Nothing is kept on this computer; the report is exactly what the page showed before sending.
 */

/** Version, system and the software set up on this computer, attached to every report. */
export function feedback_client(bridge) {
  return { version: __APP_VERSION__, os: navigator.userAgentData?.platform || navigator.platform || "", software: bridge.feedback_software() };
}

/** Send one report; a refusal is told in the corner. Returns whether it arrived. */
export async function send_feedback(bridge, report) {
  try {
    await bridge.send_feedback(report);
    bridge.notify("info", t("已发给开发者，谢谢反馈"));
    return true;
  } catch (failure) {
    bridge.notify("error", t("发给开发者失败：{value1}", { value1: failure.message }));
    return false;
  }
}
