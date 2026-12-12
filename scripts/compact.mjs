// Lossless storage for large local score files and private KV backups.
// Small files and the primary directory keep their original JSON format.
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const format = 'sqs-br-1';
export const sha256 = text => createHash('sha256').update(text).digest('hex');

export function compact(text) {
  if (text.length < 32_768 || Buffer.byteLength(text) > 128 * 1024 * 1024) return text;
  const data = brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
  const packed = JSON.stringify({ format, sha256: sha256(text), data: data.toString('base64') });
  return packed.length < text.length ? packed : text;
}

export function expand(text) {
  if (!text.startsWith('{"format":"' + format + '",')) return text;
  const value = JSON.parse(text);
  const original = brotliDecompressSync(Buffer.from(value.data, 'base64'), { maxOutputLength: 128 * 1024 * 1024 }).toString();
  if (sha256(original) !== value.sha256) throw new Error('Archive checksum failed.');
  return original;
}
