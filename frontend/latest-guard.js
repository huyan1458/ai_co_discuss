/**
 * Minimal per-key request generation guard and read-only cache scope helper.
 * Used across frontend views/dialogs so stale async responses are discarded consistently without a cache framework.
 */

/** Create a per-key generation counter (`next` starts a new read/action, `is_current` checks if it is still latest). */
export function create_latest_guard() {
  const generations = new Map();
  let epoch = 0;
  return {
    next(key = "") {
      const value = (generations.get(key) || 0) + 1;
      generations.set(key, value);
      return { epoch, value };
    },
    is_current(token, key = "") {
      return Boolean(token) && token.epoch === epoch && generations.get(key) === token.value;
    },
    invalidate(key = "") {
      generations.set(key, (generations.get(key) || 0) + 1);
    },
    invalidate_all() {
      epoch += 1;
      generations.clear();
    },
  };
}

/** Stable scope string (`origin|machine|account`) for isolating browser storage and resetting memory caches on switch. */
export function cache_scope(view) {
  const origin = typeof location !== "undefined" ? location.origin : "";
  const machine = view?.launch?.relay?.id || (view?.launch?.remote ? "remote" : "local");
  const account = view?.entry_account || (view?.admin?.logged_in ? view.admin.profile?.username || "signed-in" : "");
  return `${origin}|${machine}|${account}`;
}
