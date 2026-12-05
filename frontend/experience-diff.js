// Character-level difference between an old and a new wording, for the before/after views on the experience page.
const MAX_DIFF = 0.6;
export function diff_parts(before, after) {
  const a = [...String(before || "")], b = [...String(after || "")];
  if (!a.length || a.length * b.length > 2_000_000) return null;
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const kept = table[0][0];
  if (1 - kept / Math.max(a.length, b.length) > MAX_DIFF) return null;
  const added = [], removed = [];
  const push = (list, text, changed) => { const last = list.at(-1); if (last && last.changed === changed) last.text += text; else list.push({ text, changed }); };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push(added, b[j], false); push(removed, a[i], false); i++; j++; }
    else if (j < b.length && (i >= a.length || table[i][j + 1] >= table[i + 1][j])) { push(added, b[j], true); j++; }
    else { push(removed, a[i], true); i++; }
  }
  return { added: tidy(added), removed: tidy(removed) };
}
// Two changes only a character or two apart read as one; a change of punctuation or spaces alone is not marked.
const TRIVIAL = /^[\s\p{P}]*$/u;
function tidy(parts) {
  const merged = [];
  for (const part of parts) {
    const last = merged.at(-1), before = merged.at(-2);
    if (part.changed && last && !last.changed && before?.changed && [...last.text].length <= 2) {
      merged.pop();
      before.text += last.text + part.text;
    } else if (last && last.changed === part.changed) last.text += part.text;
    else merged.push({ ...part });
  }
  return merged.map(part => part.changed && TRIVIAL.test(part.text) ? { ...part, changed: false } : part);
}

// The rules in a host-readable text, by entry id. Reads both layouts the host gets: "[id] text" before the first
// merge and "- text [id]" under section headings after; a leading list marker is not part of the rule.
const ID_FIRST = /^\[([^\]\s]+)\]\s?(.*)$/, ID_LAST = /^(.*?)\s*\[([^\]\s]+)\]$/;
const bare = text => text.replace(/^(?:[-*]\s+)+/, "").trim();
function entry_map(text) {
  const map = new Map();
  let open = null, pending = [];
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s/.test(line)) continue;
    let match = line.match(ID_FIRST);
    if (match) { open = match[1]; pending = []; map.set(open, match[2]); continue; }
    match = open ? null : line.match(ID_LAST);
    if (match) { map.set(match[2], [...pending, match[1]].join("\n")); pending = []; continue; }
    if (open) map.set(open, map.get(open) + "\n" + line);
    else pending.push(line);
  }
  for (const [id, value] of map) map.set(id, bare(value));
  return map;
}
/** What a merge changed, rule by rule (matched by entry id, not by line position). */
export function entry_changes(before, after) {
  const old_rules = entry_map(before), new_rules = entry_map(after);
  const changed = [], added = [], removed = [];
  for (const [id, text] of new_rules) {
    if (!old_rules.has(id)) added.push(text);
    else if (old_rules.get(id) !== text) changed.push({ before: old_rules.get(id), after: text, parts: diff_parts(old_rules.get(id), text) });
  }
  for (const [id, text] of old_rules) if (!new_rules.has(id)) removed.push(text);
  return { changed, added, removed, same: new_rules.size - added.length - changed.length };
}
