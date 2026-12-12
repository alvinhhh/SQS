import { reasonLabels } from '../match-reasons.js';
import { isStaffEntry } from '../roles.js';

// Jev's directional answers use the lower Discord ID as "first".
export function matchScore(viewer, peer, answers, roles) {
  const first = viewer.id < peer.id;
  const wants = first ? answers.firstWants : answers.secondWants;
  const wantedBy = first ? answers.secondWants : answers.firstWants;
  const helpedByPeer = first ? answers.firstHelped : answers.secondHelped;
  const helpsPeer = first ? answers.secondHelped : answers.firstHelped;
  const base = 0.32 * answers.topic + 0.24 * wants + 0.12 * wantedBy +
    0.16 * helpedByPeer + 0.08 * helpsPeer + 0.08 * answers.ground;

  // The help rubric values general experience at 0.3. Give stronger evidence of help
  // in either direction an extra lift when the two people work on different topics.
  const practicalFit = Math.max(0, Math.max(helpedByPeer, helpsPeer) - 0.3) / 0.7;
  const score = base + 0.08 * practicalFit * (1 - answers.topic);
  return isStaffEntry(viewer, roles) && isStaffEntry(peer, roles) ? score * 0.5 : score;
}

export function matchProfile(person) {
  const selected = person.privateSelection === false ? person.selectedIntro : '';
  return { subjects: person.subjects || [], intro: [person.intro, selected].filter(Boolean).join('\n\n') };
}

export function matchReason(viewer, peer, answers) {
  const first = viewer.id < peer.id;
  const wants = first ? answers.firstWants : answers.secondWants;
  const wantedBy = first ? answers.secondWants : answers.firstWants;
  const helped = first ? answers.firstHelped : answers.secondHelped;
  const helps = first ? answers.secondHelped : answers.firstHelped;
  const bonus = 0.08 * (Math.max(0, Math.max(helped, helps) - 0.3) / 0.7) * (1 - answers.topic);
  const signals = [
    [answers.topic, 0.32 * answers.topic, answers.topic >= 0.85 ? reasonLabels.topic : reasonLabels.related],
    [wants, 0.24 * wants, reasonLabels.wants],
    [wantedBy, 0.12 * wantedBy, reasonLabels.wantedBy],
    [helped, 0.16 * helped + (helped >= helps ? bonus : 0), reasonLabels.helped],
    [helps, 0.08 * helps + (helps > helped ? bonus : 0), reasonLabels.helps],
    [answers.ground, 0.08 * answers.ground, reasonLabels.ground],
  ].filter(([raw]) => raw >= 0.75);
  if (!signals.length) return null;
  const [, , reason] = signals.reduce((best, signal) => signal[1] > best[1] ? signal : best);
  return reason;
}

export function rankMatches(people, answersFor, roles, options) {
  return rankScored(people, (viewer, peer) => {
    const answers = answersFor(viewer, peer);
    return { score: matchScore(viewer, peer, answers, roles), reason: matchReason(viewer, peer, answers) };
  }, options);
}

export function rankScored(people, edgeFor, { floor = 0.12, keep = 25 } = {}) {
  const ordered = [...people].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rows = new Map();
  const inbound = new Map(ordered.map(person => [person.id, 0]));
  for (const viewer of ordered) {
    const row = [];
    for (const peer of ordered) {
      if (viewer === peer) continue;
      const { score, reason } = edgeFor(viewer, peer);
      inbound.set(peer.id, inbound.get(peer.id) + score);
      if (score >= floor) row.push({ id: peer.id, score, reason });
    }
    rows.set(viewer.id, row);
  }
  const count = Math.max(1, ordered.length - 1);
  const average = [...inbound.values()].reduce((sum, n) => sum + n, 0) / Math.max(1, ordered.length);
  // Discount broadly popular peers proportionally, preserving raw-score eligibility.
  const adjusted = entry => entry.score / (1 + Math.max(0, inbound.get(entry.id) - average) / count);
  for (const [id, row] of rows) {
    rows.set(id, row.sort((a, b) => adjusted(b) - adjusted(a)).slice(0, keep));
  }
  return rows;
}
