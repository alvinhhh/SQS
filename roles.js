// Roles are configured by the operator.
export const ROLES = new Map();
const STAFF_BADGE = 'academy staff';

export function rolesFor(env) {
  let entries = env?.PREVIEW_ROLES;
  if (!entries && env?.CATALOG_ROLES) {
    try { entries = JSON.parse(env.CATALOG_ROLES); } catch { return ROLES; }
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return ROLES;
  return new Map(Object.entries(entries).filter(([id, role]) =>
    /^\d{1,25}$/.test(id) && typeof role?.flair === 'string' && role.flair.trim() && ['mod', 'staff'].includes(role.group)));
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
