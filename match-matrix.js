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

export async function digest(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

// With answers in thousandths, the weighted score (including the 0.7
// divisor in the bonus) is a multiple of 1/8,750,000 before floating
// point rounding. Keep the integer, the exact rounding difference in
// the low word, and the reason in 24 + 4 + 4 bits. Never round a tie.
// Fall back to the original Float64 row if any value cannot round-trip.
const scale = 8_750_000;
const absent = 0xffffffff;
function storeRow(row) {
  const { data, view } = row;
  const packed = new Uint8Array(data.length / STRIDE * 8);
  const output = new DataView(packed.buffer);
  const scratch = new DataView(new ArrayBuffer(8));
  for (let i = 0, j = 0; i < data.length; i += STRIDE, j += 8) {
    const codes = data[i + 16];
    if (codes === MISSING) {
      output.setUint32(j, absent);
      output.setUint32(j + 4, absent);
      continue;
    }
    for (let side = 0; side < 2; side++) {
      const at = i + 8 * side;
      const units = Math.round(view.getFloat64(at) * scale);
      scratch.setFloat64(0, units / scale);
      const difference = view.getUint32(at + 4) - scratch.getUint32(4);
      if (view.getUint32(at) !== scratch.getUint32(0) || difference < -8 || difference > 7) return encode(data);
      const code = (codes >> (side * 4)) & 15;
      output.setUint32(j + 4 * side, (units << 8) | ((difference & 15) << 4) | code);
    }
  }
  return '~' + encode(packed);
}

function expandRow(bytes, slot) {
  if (bytes.length !== slot * 8) throw new Error('Incomplete match cache row.');
  const packed = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const data = new Uint8Array(slot * STRIDE);
  const view = new DataView(data.buffer);
  for (let i = 0, j = 0; i < data.length; i += STRIDE, j += 8) {
    if (packed.getUint32(j) === absent && packed.getUint32(j + 4) === absent) {
      data[i + 16] = MISSING;
      continue;
    }
    for (let side = 0; side < 2; side++) {
      const value = packed.getUint32(j + 4 * side);
      const at = i + 8 * side;
      view.setFloat64(at, (value >>> 8) / scale);
      const difference = (value << 24) >> 28; // sign-extend the 4-bit correction
      const low = view.getUint32(at + 4) + difference;
      if (low < 0 || low > 0xffffffff || (value & 15) > MATCH_REASONS.length) throw new Error('Invalid packed match.');
      view.setUint32(at + 4, low);
      data[i + 16] |= (value & 15) << (side * 4);
    }
  }
  return data;
}

function decode(row, slot) {
  if (row.slot !== slot || !/^[0-9a-f]{64}$/.test(row.marker)) throw new Error('Invalid match cache index.');
  const compact = row.data.startsWith('~');
  const text = compact ? row.data.slice(1) : row.data;
  let data;
  if (Uint8Array.fromBase64) data = Uint8Array.fromBase64(text);
  else {
    const binary = atob(text);
    data = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  }
  if (compact) data = expandRow(data, slot);
  if (data.length !== slot * STRIDE) throw new Error('Incomplete match cache row.');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += STRIDE) {
    if (data[i + 16] === MISSING) continue;
    const a = view.getFloat64(i), b = view.getFloat64(i + 8);
    if ((data[i + 16] & 15) > MATCH_REASONS.length || (data[i + 16] >> 4) > MATCH_REASONS.length ||
      !(a >= 0 && a <= 1.1 && b >= 0 && b <= 1.1)) throw new Error('Invalid cached match.');
  }
  return data;
}

// Reuse a pair only if both input fingerprints are unchanged. A new member can
// land anywhere in the ID order, so the old slot numbers are not stable IDs.
export async function matchMatrix(people, saved = []) {
  const ordered = [...people].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ids = new Set(ordered.map(person => person.id));
  if (ids.size !== people.length || ordered.some(p => !validMemberId(p.id))) throw new Error('Invalid matching roster.');
  const markers = await Promise.all(ordered.map(person =>
    digest(JSON.stringify([SCORE_VERSION, RUBRIC, JEV_MODEL, person.id, matchProfile(person)]))));
  const prior = new Map(saved.map((row, i) => [row.marker, { slot: i, data: decode(row, i) }]));
  if (prior.size !== saved.length) throw new Error('Duplicate match cache row.');
  const dirty = new Set();
  let aligned = true;
  const rows = markers.map((marker, i) => {
    const previous = prior.get(marker);
    // The common case is one new member at the end. Reuse every unchanged
    // prefix row directly instead of allocating and copying each pair.
    if (previous?.slot !== i) aligned = false;
    if (aligned) {
      const data = previous.data;
      return { data, view: new DataView(data.buffer, data.byteOffset, data.byteLength) };
    }
    dirty.add(i);
    const data = new Uint8Array(i * STRIDE);
    if (!previous) {
      for (let offset = 16; offset < data.length; offset += STRIDE) data[offset] = MISSING;
      return { data, view: new DataView(data.buffer) };
    }
    for (let j = 0; j < i; j++) {
      const peer = prior.get(markers[j]);
      if (!peer || previous.slot <= peer.slot) {
        data[j * STRIDE + 16] = MISSING;
        continue;
      }
      const offset = peer.slot * STRIDE;
      data.set(previous.data.subarray(offset, offset + STRIDE), j * STRIDE);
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
    const staff = ordered.map(person => isStaffEntry(person, roles));
    return rankScored(ordered, (i, j) => {
      const row = rows[Math.max(i, j)];
      const offset = Math.min(i, j) * STRIDE;
      if (row.data[offset + 16] === MISSING) throw new Error('Cannot publish incomplete matches.');
      const score = row.view.getFloat64(offset + (i < j ? 0 : 8));
      return staff[i] && staff[j] ? score * 0.5 : score;
    }, (i, j) => {
      const code = rows[Math.max(i, j)].data[Math.min(i, j) * STRIDE + 16];
      return reason(i < j ? code & 15 : code >> 4);
    });
  }
  function changes() {
    return [...dirty].map(slot => ({ slot, marker: markers[slot], data: storeRow(rows[slot]) }));
  }
  return { gaps, rankings, changes, committed: () => dirty.clear() };
}

// Only the signed-in viewer's row is selected on a directory read.
export function packRanking(row) {
  return row.map(entry => [entry.id, label(entry.reason)]);
}

// Separate the two formats by snapshot key. An older reader can still use
// the bulk rankings on rollback without mistaking positions for member IDs.
export const overlayKey = fingerprint => 'v2:' + fingerprint;

export function originalRanking(doc, id, members) {
  return members.get(id) || { matches: doc.messageMatches?.[id], matchReasons: doc.messageMatchReasons?.[id] };
}

// Copy a position from this owner's original list only when both the ID and
// reason match. All new pairs remain literal. A new owner with an empty list
// still needs a row for coverage checks.
export function rankingOverlay(doc, rankings) {
  const people = new Map(doc.students.map(person => [person.id, person]));
  const rows = [];
  for (const [id, row] of rankings) {
    const { matches, matchReasons } = originalRanking(doc, id, people);
    if (!Array.isArray(matches)) {
      rows.push([id, packRanking(row)]);
      continue;
    }
    const sameReason = peer => (matchReasons?.[peer.id] ?? null) === peer.reason;
    if (matches.length === row.length && row.every((peer, i) => matches[i] === peer.id && sameReason(peer))) continue;
    rows.push([id, row.map(peer => {
      const index = matches.indexOf(peer.id);
      return index >= 0 && sameReason(peer) ? index : [peer.id, label(peer.reason)];
    })]);
  }
  return rows;
}

export function unpackRanking(text, original) {
  const items = JSON.parse(text);
  const invalid = () => { throw new Error('Invalid published matches.'); };
  if (!Array.isArray(items) || items.length > 25) invalid();
  const matches = [], matchReasons = {};
  for (const item of items) {
    let id, explanation;
    if (Number.isInteger(item) && Array.isArray(original?.matches) && item >= 0 && item < original.matches.length) {
      id = original.matches[item];
      explanation = original.matchReasons?.[id];
      if (explanation != null && !MATCH_REASONS.includes(explanation)) invalid();
    } else {
      if (!Array.isArray(item) || item.length !== 2 || !Number.isInteger(item[1]) ||
          item[1] < 0 || item[1] > MATCH_REASONS.length) invalid();
      id = item[0];
      explanation = reason(item[1]);
    }
    if (!validMemberId(id) || matches.includes(id)) invalid();
    matches.push(id);
    if (explanation) matchReasons[id] = explanation;
  }
  return { matches, matchReasons };
}
