// Who has a role on the catalog, by Discord ID, and what it lets them do.
//
// - "mod": the people who built and run the catalog. They moderate posts and see the organizer view.
// - "staff": founders and staff of the Academy. They moderate posts and see the organizer view too,
//   and are also listed apart from SQS members as the Academy team and left out of peer matching.
//
// The group decides how a name is shown (its flair and the Academy team), not what the person may do:
// everyone with a role moderates.
//
// The flair is the short label shown beside the name, as on a forum.
export const ROLES = new Map([
  ['1566207705784262830', { flair: 'Creator', group: 'mod' }],
  ['1433289711388196874', { flair: 'Contributor', group: 'mod' }],
  ['1094305756083388416', { flair: 'Guide · Server owner', group: 'staff' }],
  ['917885545105997884', { flair: 'Guide', group: 'staff' }],
  ['769301199346204692', { flair: 'CEO, The Academy', group: 'staff' }],
]);

const STAFF_BADGE = 'academy staff';

// The roles in force. Only the local preview passes its own (fictional members have fictional IDs);
// the deployed Worker always uses the list above.
export function rolesFor(env) {
  const extra = env && env.PREVIEW_ROLES;
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return new Map(Object.entries(extra).filter(([, role]) => role && (role.group === 'mod' || role.group === 'staff')));
  }
  return ROLES;
}

export const roleOf = (memberId, roles = ROLES) => roles.get(String(memberId || '')) || null;
// Anyone with a role moderates and sees the organizer view.
export const isModerator = (memberId, roles = ROLES) => Boolean(roleOf(memberId, roles));
export const canOrganize = (memberId, roles = ROLES) => Boolean(roleOf(memberId, roles));

// Academy staff: by role, or by the "Academy Staff" badge the operator can put on an entry.
export function isStaffEntry(student, roles = ROLES) {
  if (!student) return false;
  if (roleOf(student.id, roles)?.group === 'staff') return true;
  return String(student.badge || '').trim().toLowerCase() === STAFF_BADGE;
}

// What a name carries wherever it is shown: the flair, and whether the person is on the Academy team.
export function flairOf(memberId, roles = ROLES) {
  const role = roleOf(memberId, roles);
  if (!role) return {};
  return { flair: role.flair, ...(role.group === 'staff' ? { staff: true } : { mod: true }) };
}
