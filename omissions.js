// Apply durable erasures to a directory snapshot, including rankings that still mention the member.
export function withoutOmissions(doc, ids) {
  const excluded = new Set([...(doc.optOut || []), ...ids]);
  if (!excluded.size) return doc;
  let changed = excluded.size !== (doc.optOut || []).length;
  const students = [];
  for (const member of doc.students) {
    if (!member) {
      changed = true;
      continue;
    }
    if (excluded.has(member.id) || excluded.has(member.discord)) {
      changed = true;
      continue;
    }
    if (member.matches?.some(id => excluded.has(id))) {
      changed = true;
      students.push({ ...member, matches: member.matches.filter(id => !excluded.has(id)) });
    } else {
      students.push(member);
    }
  }
  return changed ? { ...doc, students, optOut: [...excluded] } : doc;
}
