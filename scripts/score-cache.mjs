// The local cache includes all six answers. The deployed cache is derived
// from these only when the same ordered inputs and rubric are still current.
import { createHash } from 'node:crypto';
import { dimensions, RUBRIC } from '../jev.js';
import { matchProfile } from './match-score.mjs';

const encoded = new WeakMap();
function input(person) {
  if (!encoded.has(person)) encoded.set(person, JSON.stringify(matchProfile(person)));
  return encoded.get(person);
}

export const pairKey = (a, b) => a.id + '|' + b.id;
export function fingerprint(a, b) {
  return createHash('sha256').update('[' + RUBRIC + ',' + input(a) + ',' + input(b) + ']').digest('hex').slice(0, 16);
}
export function validAnswer(answer, print) {
  return answer?.print === print && dimensions.every(name =>
    Number.isFinite(answer[name]) && answer[name] >= 0 && answer[name] <= 1);
}
