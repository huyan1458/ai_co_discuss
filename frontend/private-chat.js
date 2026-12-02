/**
 * Which member and execution the private-chat page shows. The jump buttons on message cards set them before switching
 * to the page; the page keeps them while the user changes tabs.
 */
import { reactive } from "vue";
import { cache_scope } from "./latest-guard.js";

export const private_chat = reactive({ room_key: "", member: "", execution_id: null });
const sessions = new Map();

export function private_room_key(view) {
  return JSON.stringify([cache_scope(view), view?.room?.id]);
}

/** Keep member history and its in-flight compose state in memory across tab switches. */
export function private_session(key) {
  if (!sessions.has(key)) sessions.set(key, {
    chats: [], approvals: [], details: new Map(), open_output: new Set(), read: false,
    composer: reactive({ draft: "", files: [], pending: null, failed: new Map(), history: [] }),
  });
  return sessions.get(key);
}

/** Show one member's execution on the private-chat page; `act` is the room's action dispatcher. */
export function open_private_chat(act, member, execution_id = null) {
  private_chat.room_key = private_room_key(window.discuss_view?.snapshot());
  private_chat.member = member;
  private_chat.execution_id = execution_id;
  act("tab", "private");
}
