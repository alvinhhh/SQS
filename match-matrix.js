// One row per member, ordered by Discord ID. Row i holds the scores against
// 0..i-1. No introductions, names or raw Jev answers go into this cache.
import { matchProfile, matchReason, matchScore, rankScored } from './scripts/match-score.mjs';
import { MATCH_REASONS } from './match-reasons.js';
import { isStaffEntry } from './roles.js';
import { JEV_MODEL, RUBRIC } from './jev.js';
import { validMemberId } from './omissions.js';

const STRIDE = 17; // Two Float64s (preserve the original ranking, including ties) and two reason codes.
const MISSING = 255;
const SCORE_VERSION = 1; // Increment for changes to score weights, reasons or encoding.
const label = reason => MATCH_REASONS.indexOf(reason) + 1;
const reason = code => MATCH_REASONS[code - 1] || null;

export async function digest(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function encode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function decode(row, slot) {
  if (row.slot !== slot || !/^[0-9a-f]{64}$/.test(row.marker)) throw new Error('Invalid match cache index.');
  const data = Uint8Array.from(atob(row.data), c => c.charCodeAt(0));
  if (data.length !== slot * STRIDE) throw new Error('Incomplete match cache row.');
  const view = new DataView(data.buffer);
  for (let i = 0; i < data.length; i += STRIDE) {
    if (data[i + 16] === MISSING) continue;
    if ((data[i + 16] & 15) > MATCH_REASONS.length || (data[i + 16] >> 4) > MATCH_REASONS.length ||
      ![view.getFloat64(i), view.getFloat64(i + 8)].every(n => n >= 0 && n <= 1.1)) throw new Error('Invalid cached match.');
  }
  return data;
}

// Reuse a pair only if both input fingerprints are unchanged. A new member can
// land anywhere in the ID order, so the old slot numbers are not stable IDs.
export async function matchMatrix(people, saved = []) {
  const ordered = [...people].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const position = new Map(ordered.map((person, index) => [person.id, index]));
  if (position.size !== people.length || ordered.some(p => !validMemberId(p.id))) throw new Error('Invalid matching roster.');
  const markers = await Promise.all(ordered.map(person =>
    digest(JSON.stringify([SCORE_VERSION, RUBRIC, JEV_MODEL, person.id, matchProfile(person)]))));
  const prior = new Map(saved.map((row, i) => [row.marker, { slot: i, data: decode(row, i) }]));
  const dirty = new Set();
  const rows = markers.map((marker, i) => {
    const previous = prior.get(marker);
    const data = new Uint8Array(i * STRIDE);
    if (saved[i]?.marker !== marker) dirty.add(i);
    for (let j = 0; j < i; j++) {
      const peer = prior.get(markers[j]);
      if (!previous || !peer || previous.slot <= peer.slot) {
        data[j * STRIDE + 16] = MISSING;
        dirty.add(i);
        continue;
      }
      const offset = peer.slot * STRIDE;
      data.set(previous.data.subarray(offset, offset + STRIDE), j * STRIDE);
      if (peer.slot !== j) dirty.add(i);
    }
    return { data, view: new DataView(data.buffer) };
  });

  function* gaps() {
    for (let i = 1; i < ordered.length; i++) {
      for (let j = 0; j < i; j++) {
        const offset = j * STRIDE;
        if (rows[i].data[offset + 16] !== MISSING) continue;
        const a = ordered[j], b = ordered[i];
        yield { a, b, fill(answers) {
          // Apply the staff penalty at ranking time. Role changes need no API call.
          const first = { id: a.id }, second = { id: b.id };
          rows[i].view.setFloat64(offset, matchScore(first, second, answers));
          rows[i].view.setFloat64(offset + 8, matchScore(second, first, answers));
          rows[i].data[offset + 16] = label(matchReason(a, b, answers)) | (label(matchReason(b, a, answers)) << 4);
          dirty.add(i);
        } };
      }
    }
  }

  function rankings(roles) {
    const staff = new Set(ordered.filter(p => isStaffEntry(p, roles)).map(p => p.id));
    return rankScored(ordered, (viewer, peer) => {
      const i = position.get(viewer.id), j = position.get(peer.id);
      const { data, view } = rows[Math.max(i, j)];
      const offset = Math.min(i, j) * STRIDE;
      const code = data[offset + 16];
      if (code === MISSING) throw new Error('Cannot publish incomplete matches.');
      const penalty = staff.has(viewer.id) && staff.has(peer.id) ? 0.5 : 1;
      return { score: view.getFloat64(offset + (i < j ? 0 : 8)) * penalty, reason: reason(i < j ? code & 15 : code >> 4) };
    });
  }
  function changes() {
    return [...dirty].map(slot => ({ slot, marker: markers[slot], data: encode(rows[slot].data) }));
  }
  return { gaps, rankings, changes };
}

// Only the signed-in viewer's row is selected on a directory read.
export function packRanking(row) {
  return row.map(entry => [entry.id, label(entry.reason)]);
}

export function unpackRanking(text) {
  const items = JSON.parse(text);
  if (!Array.isArray(items) || items.length > 25 || items.some(pair => !Array.isArray(pair) ||
    pair.length !== 2 || !validMemberId(pair[0]) || !Number.isInteger(pair[1]) || pair[1] < 0 || pair[1] > MATCH_REASONS.length)) {
    throw new Error('Invalid published matches.');
  }
  return { matches: items.map(([id]) => id),
    matchReasons: Object.fromEntries(items.filter(([, code]) => code).map(([id, code]) => [id, reason(code)])) };
}
