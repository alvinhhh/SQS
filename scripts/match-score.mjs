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
  const ordered = [...people].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const n = ordered.length;
  const scores = new Float64Array(n * n);
  const answers = new Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const reply = answersFor(ordered[i], ordered[j]);
      answers[i * n + j] = reply;
      scores[i * n + j] = matchScore(ordered[i], ordered[j], reply, roles);
    }
  }
  return rankScored(ordered, (i, j) => scores[i * n + j],
    (i, j) => matchReason(ordered[i], ordered[j], answers[i * n + j]), options);
}

// Both readers give us members in ID order and constant-time access to a
// directional score. Read scores in that same order to preserve rounding and
// stable ties. Only the top few need objects, IDs and a reason.
export function rankScored(ordered, scoreAt, reasonAt, { floor = 0.12, keep = 25 } = {}) {
  const n = ordered.length;
  const inbound = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) if (i !== j) inbound[j] += scoreAt(i, j);
  }
  const average = inbound.reduce((sum, total) => sum + total, 0) / Math.max(1, n);
  const penalty = inbound.map(total => 1 + Math.max(0, total - average) / Math.max(1, n - 1));
  const limit = Math.min(n, Math.max(0, Math.floor(keep)));
  const best = new Uint32Array(limit);
  const adjusted = new Float64Array(limit);
  const rows = new Map();
  for (let i = 0; i < n; i++) {
    let length = 0;
    for (let j = 0; j < n && limit; j++) {
      if (i === j) continue;
      const score = scoreAt(i, j);
      if (score < floor) continue;
      const value = score / penalty[j];
      if (length === limit && value <= adjusted[length - 1]) continue;
      if (length < limit) length++;
      let at = length - 1;
      while (at > 0 && value > adjusted[at - 1]) {
        adjusted[at] = adjusted[at - 1];
        best[at] = best[at - 1];
        at--;
      }
      adjusted[at] = value;
      best[at] = j;
    }
    const row = [];
    for (let at = 0; at < length; at++) {
      const j = best[at];
      row.push({ id: ordered[j].id, score: scoreAt(i, j), reason: reasonAt(i, j) });
    }
    rows.set(ordered[i].id, row);
  }
  return rows;
}
