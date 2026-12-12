// Identity comparisons are exact. A padded ID would silently miss its privacy record.
export const validMemberId = id => typeof id === 'string' && id.length > 0 && id.trim() === id && !id.includes('|');

// Apply durable erasures to a directory snapshot, including rankings that still mention the member.
export function withoutOmissions(doc, ids) {
  const excluded = new Set([...(doc.optOut || []), ...ids]);
  if (!excluded.size) return doc;
  let changed = excluded.size !== (doc.optOut || []).length;
  for (const member of doc.students) if (member && excluded.has(member.discord)) excluded.add(member.id);
  function cleanReasons(reasons) {
    return Object.fromEntries(Object.entries(reasons).filter(([peer, label]) => {
      if (!excluded.has(peer) && !excluded.has(label)) return true;
      changed = true;
      return false;
    }));
  }
  const students = [];
  for (let member of doc.students) {
    if (!member) {
      changed = true;
      continue;
    }
    if (excluded.has(member.id) || excluded.has(member.discord)) {
      changed = true;
      continue;
    }
    if (member.matchReasons) member = { ...member, matchReasons: cleanReasons(member.matchReasons) };
    if (member.matches?.some(id => excluded.has(id))) {
      changed = true;
      students.push({ ...member, matches: member.matches.filter(id => !excluded.has(id)) });
    } else {
      students.push(member);
    }
  }
  const messageMatches = {};
  for (const [id, matches] of Object.entries(doc.messageMatches || {})) {
    if (excluded.has(id)) { changed = true; continue; }
    messageMatches[id] = matches.filter(peer => !excluded.has(peer));
    if (messageMatches[id].length !== matches.length) changed = true;
  }
  const messageMatchReasons = {};
  for (const [id, reasons] of Object.entries(doc.messageMatchReasons || {})) {
    if (excluded.has(id)) changed = true;
    else messageMatchReasons[id] = cleanReasons(reasons);
  }
  return changed ? { ...doc, students, ...(doc.messageMatchReasons ? { messageMatchReasons } : {}), optOut: [...excluded], ...(doc.messageMatches ? { messageMatches } : {}) } : doc;
}
