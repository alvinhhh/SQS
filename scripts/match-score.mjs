const isOrganizer = (member) => String(member.badge || '').trim().toLowerCase() === 'academy staff';

// Jev's directional answers use the lower Discord ID as "first".
export function matchScore(viewer, peer, answers) {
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
  return isOrganizer(viewer) && isOrganizer(peer) ? score * 0.5 : score;
}
