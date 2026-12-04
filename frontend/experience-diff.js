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
