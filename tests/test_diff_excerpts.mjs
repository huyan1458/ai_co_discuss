import assert from "node:assert/strict";
import test from "node:test";
import { diff_excerpt, diff_excerpt_recipient, excerpts_markdown, patch_lines, take_excerpts } from "../frontend/file-preview.js";

const source = { path: "src/review.js", execution_id: 42, diff_member: "Codex-2" };
const patch = "@@ -10,3 +20,3 @@\n unchanged\n-old @all\n+new @all\n ";
const lines = patch_lines(patch);

test("diff comments keep both source counters and quote the original selected patch", () => {
  assert.deepEqual(lines.map(({ old_line, new_line }) => [old_line, new_line]), [
    [undefined, undefined], [10, 20], [11, undefined], [undefined, 21], [12, 22],
  ]);
  const selections = [[2, 2, "old", 11, 11], [4, 3, "new", 21, 22], [3, 2, "patch", 3, 4]];
  const excerpts = selections.map(([first, last, side, start, end]) => {
    const excerpt = diff_excerpt(lines, first, last, source);
    assert.deepEqual([excerpt.diff_side, excerpt.start, excerpt.end], [side, start, end]);
    return { ...excerpt, comment: "Fix the behavior\n\n注释 2：这只是批注正文" };
  });
  const serialized = excerpts_markdown(excerpts);
  assert.match(serialized, /旧第 11 行（已删除）/);
  assert.match(serialized, /差异第 3–4 行/);
  assert.match(serialized, /> -old @all\n> \+new @all/);
  const restored = take_excerpts(`Please review\n\n${serialized}`);
  assert.equal(restored.text, "Please review");
  assert.deepEqual(restored.excerpts.map(({ id, ...fields }) => fields), excerpts);
  assert.equal(new Set(restored.excerpts.map(({ id }) => id)).size, excerpts.length);
});

test("diff comment parsing leaves ordinary or malformed quote blocks in the draft", () => {
  for (const text of [
    "Please review\n\n> + an ordinary addition\n> - an ordinary deletion",
    "注释 1：`src/review.js` 差异第 1–2 行\n\n> + added\n> - removed",
    '注释 1：`src/review.js`（执行 #42 · "Codex-2"） 旧第 1 行\n\n> - removed',
    '注释 1：`src/review.js`（执行 #42 · "Codex-2"） 第 1 行\n\n> prose',
  ]) assert.deepEqual(take_excerpts(text), { text, excerpts: [] });

  const ordinary = { path: "note.md", name: "note.md", start: 3, end: 3, text: "ordinary", comment: "" };
  const combined = [ordinary, { ...diff_excerpt(lines, 3, 3, source), comment: "" }];
  assert.deepEqual(take_excerpts(excerpts_markdown(combined)).excerpts.map(({ id, ...fields }) => fields), combined);
  const blank = { ...diff_excerpt(lines, 4, 4, source), comment: "" };
  assert.equal(take_excerpts(excerpts_markdown([blank]).trim()).excerpts[0].text, " ");
});

test("the review shortcut suggests only a single common origin and never overrides an explicit recipient", () => {
  const excerpt = diff_excerpt(lines, 2, 3, source);
  assert.equal(diff_excerpt_recipient([excerpt, { ...excerpt, execution_id: 43 }], false), "Codex-2");
  assert.equal(diff_excerpt_recipient([excerpt, { ...excerpt, diff_member: "Other" }], false), "");
  assert.equal(diff_excerpt_recipient([excerpt, { ...excerpt, diff_member: "" }], false), "");
  assert.equal(diff_excerpt_recipient([excerpt], true), "");
  assert.equal(diff_excerpt_recipient([], false), "");
});

test("trailing CRLF and a first-line BOM stay out of excerpts", () => {
  const rows = patch_lines("@@ -1 +1 @@\n-\uFEFFold\r\n+\uFEFFnew\r\n");
  assert.deepEqual(rows.slice(1).map(({ cr, bom, show_cr }) => [cr, bom, show_cr]), [
    [true, true, undefined], [true, true, undefined],
  ]);
  assert.deepEqual(rows.map(({ text }) => text), ["@@ -1 +1 @@", "-\uFEFFold", "+\uFEFFnew"]);
  assert.equal(diff_excerpt(rows, 1, 2, source).text, "-old\n+new");
});

test("only CRLF rows in a mixed hunk show CR, ignoring no-newline markers", () => {
  const rows = patch_lines("@@ -1 +1 @@\n-old\r\n+new\n@@ -3 +3 @@\n-last\r\n+\uFEFFtail\n\\ No newline at end of file\n");
  assert.deepEqual(rows.flatMap(({ show_cr }, index) => show_cr ? [index] : []), [1]);
  assert.equal(rows[4].cr, true);
  assert.equal(rows[6].text, "\\ No newline at end of file");
  assert.equal(rows[6].new_line, undefined);
  assert.equal(diff_excerpt(rows, 5, 5, source).text, "+\uFEFFtail");
});
