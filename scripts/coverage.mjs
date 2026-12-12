import { savedSubjectReview, selectedBatches } from '../catalog-storage.js';

export const TARGET_MATCHES = 25;

// Checks ranking and subject-review coverage across bulk entries and active saved introductions.
export function coverageOf(directory, messages = [], chosen = new Map(), { target = TARGET_MATCHES } = {}) {
  const students = directory?.students;
  if (!Array.isArray(students) || students.some(student => typeof student?.id !== 'string' || !student.id.trim())
      || new Set(students.map(student => student.id)).size !== students.length) {
    throw new Error('Cannot check coverage without a valid roster of distinct members.');
  }
  const saved = selectedBatches(directory, messages);
  const people = new Map(students.map((student) => [student.id, student.matches ?? []]));
  for (const [id] of saved) {
    if (!people.has(id)) people.set(id, directory.messageMatches?.[id] ?? []);
  }
  const staleOwners = [...new Set([
    ...Object.keys(directory.messageMatches || {}),
    ...Object.keys(directory.messageMatchReasons || {}),
  ])].filter((id) => !people.has(id));
  const expected = Math.min(target, Math.max(0, people.size - 1));
  const unranked = [];
  const short = [];
  const invalid = [];
  let valid = 0;
  for (const [id, matches] of people) {
    const hasBad = !Array.isArray(matches) || matches.some((peer) => typeof peer !== 'string' || peer === id || !people.has(peer))
      || new Set(matches).size !== matches.length;
    if (hasBad) invalid.push(id);
    else if (expected === 0) valid++;
    else if (!matches.length) unranked.push(id);
    else if (matches.length < expected) short.push({ id, count: matches.length });
    else valid++;
  }
  const unreviewed = [];
  for (const [id, batch] of saved) {
    if (chosen.has(id) || batch.some((row) => row.removed != null && row.removed !== '[]')) continue;
    if (savedSubjectReview(batch) === null) unreviewed.push(id);
  }
  return {
    total: people.size,
    expected,
    valid,
    unranked,
    short,
    invalid,
    staleOwners,
    unreviewed,
    summary: `Coverage: ${valid}/${people.size} members have ${expected} valid peers (${unranked.length} unranked, ${short.length} short, ${invalid.length} invalid, ${staleOwners.length} stale, ${unreviewed.length} unreviewed).`,
  };
}

const sample = (ids) => ids.length <= 8 ? ids.join(', ') : `${ids.slice(0, 8).join(', ')} (+${ids.length - 8} more)`;

export function coverageProblems(report, { strictShort = true } = {}) {
  const problems = [];
  if (report.staleOwners.length) problems.push(`${report.staleOwners.length} stale saved-message ranking owner${report.staleOwners.length === 1 ? '' : 's'} not in active roster (${sample(report.staleOwners)})`);
  if (report.invalid.length) problems.push(`${report.invalid.length} member${report.invalid.length === 1 ? ' has' : 's have'} invalid or duplicate match entries (${sample(report.invalid)})`);
  if (report.unranked.length) problems.push(`${report.unranked.length} member${report.unranked.length === 1 ? ' has' : 's have'} no match list (${sample(report.unranked)}; run npm run data:mesh)`);
  if (strictShort && report.short.length) problems.push(`${report.short.length} member${report.short.length === 1 ? ' has' : 's have'} fewer than ${report.expected} matches (${sample(report.short.map((item) => `${item.id}:${item.count}`))})`);
  if (report.unreviewed.length) problems.push(`${report.unreviewed.length} saved introduction${report.unreviewed.length === 1 ? ' still needs' : 's still need'} subject review (${sample(report.unreviewed)}; run npm run data:tags)`);
  return problems;
}
