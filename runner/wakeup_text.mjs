/** Private runner delivery text, separate from logs and room exports. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomic_json } from './files.mjs';

function record_path(directory, turn) {
  return join(directory, `wakeup-text-${turn}.json`);
}

/** Save the runner's exact delivery text before handing the turn to an adapter. */
export function record_wakeup_text(directory, turn, text) {
  try { atomic_json(record_path(directory, turn), text); }
  catch { /* A diagnostic write must not stop delivery. */ }
}

/** Read only after checking the owner credential and validating the turn identifier. */
export function read_wakeup_text(directory, turn) {
  try { return JSON.parse(readFileSync(record_path(directory, turn), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
