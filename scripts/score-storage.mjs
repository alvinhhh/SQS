// Local Jev answers have six 0–1 values rounded to thousandths and a
// 16-digit hex input fingerprint. Store equal fields together so Brotli
// needn't repeatedly encode member IDs, JSON field names or decimal text.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { compact, expand, sha256 } from './compact.mjs';

const format = 'sqs-scores-1';
const fields = ['topic', 'firstWants', 'secondWants', 'firstHelped', 'secondHelped', 'ground'];
const schema = ['print', ...fields];
const stride = 4 + 8 + 2 * fields.length;
const maxBytes = 128 * 1024 * 1024;

export function encodeScores(scores) {
  const keys = Object.keys(scores);
  const n = keys.length;
  const fallback = () => compact(JSON.stringify(scores));
  if (n < 512 || n * stride > maxBytes) return fallback();
  const ids = new Map();
  const bytes = Buffer.alloc(n * stride);
  for (let i = 0; i < n; i++) {
    const key = keys[i], row = scores[key];
    // Preserve other formats and higher precision exactly, including extra fields.
    const names = Object.keys(row || {});
    if (names.length !== schema.length || names.some((field, j) => field !== schema[j]) ||
        typeof row.print !== 'string' || !/^[\da-f]{16}$/.test(row.print)) return fallback();
    const pair = key.split('|');
    if (pair.length !== 2) return fallback();
    for (let side = 0; side < 2; side++) {
      const id = pair[side];
      if (!ids.has(id)) ids.set(id, ids.size);
      if (ids.size > 65536) return fallback();
      bytes.writeUInt16LE(ids.get(id), 4 * i + 2 * side);
    }
    bytes.write(row.print, 4 * n + 8 * i, 8, 'hex');
    for (let j = 0; j < fields.length; j++) {
      const value = row[fields[j]];
      const integer = Math.round(value * 1000);
      if (integer / 1000 !== value || integer < 0 || integer > 1000) return fallback();
      bytes.writeUInt16LE(integer, 12 * n + 2 * (n * j + i));
    }
  }
  const data = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
  return JSON.stringify({ format, ids: [...ids.keys()], sha256: sha256(JSON.stringify(scores)), data: data.toString('base64') });
}

export function decodeScores(text) {
  if (!text.startsWith('{"format":"' + format + '",')) return JSON.parse(expand(text));
  const value = JSON.parse(text);
  const bytes = brotliDecompressSync(Buffer.from(value.data, 'base64'), { maxOutputLength: maxBytes });
  const n = bytes.length / stride;
  if (!Number.isInteger(n) || !Array.isArray(value.ids)) throw new Error('Incomplete score cache.');
  const scores = {};
  for (let i = 0; i < n; i++) {
    const a = value.ids[bytes.readUInt16LE(4 * i)];
    const b = value.ids[bytes.readUInt16LE(4 * i + 2)];
    if (typeof a !== 'string' || typeof b !== 'string') throw new Error('Missing score cache member.');
    const row = { print: bytes.toString('hex', 4 * n + 8 * i, 4 * n + 8 * (i + 1)) };
    for (let j = 0; j < fields.length; j++) {
      row[fields[j]] = bytes.readUInt16LE(12 * n + 2 * (n * j + i)) / 1000;
    }
    scores[a + '|' + b] = row;
  }
  if (sha256(JSON.stringify(scores)) !== value.sha256) throw new Error('Score checksum failed.');
  return scores;
}
