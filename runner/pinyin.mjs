/** Match hanzi names against toneless pinyin letters; shared by the runner's file search and the web page's @ menu. */
import { PINYIN_TABLE } from './pinyin_table.mjs';

// Pinyin letters typed in place of hanzi, as while an input method is still composing ("hanc" for 寒潮).
export const PINYIN_QUERY = /^[a-z0-9]+$/;
let pinyin_readings = null;

/** The toneless readings of one hanzi, or null for any other character. */
function readings_of(char) {
  if (!pinyin_readings) {
    pinyin_readings = new Map();
    for (const line of PINYIN_TABLE.split('\n')) {
      const syllable = line.match(/^[a-z]+/)[0];
      for (const hanzi of line.slice(syllable.length)) {
        if (!pinyin_readings.has(hanzi)) pinyin_readings.set(hanzi, []);
        pinyin_readings.get(hanzi).push(syllable);
      }
    }
  }
  return pinyin_readings.get(char) || null;
}

/**
 * Whether a run of the name's characters spells the letters: each hanzi by a leading part of one of its readings
 * (so "hanc", "hc" and "hanchao" all find 寒潮), any other character by itself.
 */
export function pinyin_match(name, letters) {
  const chars = [...name.toLocaleLowerCase()];
  if (!chars.some(char => readings_of(char))) return false;
  const known = new Map();
  const spell = (at, used) => {
    if (used === letters.length) return true;
    if (at === chars.length) return false;
    const key = at * (letters.length + 1) + used;
    if (known.has(key)) return known.get(key);
    let found = false;
    const readings = readings_of(chars[at]);
    if (!readings) found = chars[at] === letters[used] && spell(at + 1, used + 1);
    for (const reading of readings || []) {
      for (let length = 1; !found && length <= reading.length && reading[length - 1] === letters[used + length - 1]; length += 1) {
        found = spell(at + 1, used + length);
      }
      if (found) break;
    }
    known.set(key, found);
    return found;
  };
  return chars.some((_, start) => spell(start, 0));
}
