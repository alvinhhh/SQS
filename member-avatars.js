// Members' Discord profile pictures.
//
// When a member with an entry signs in, Discord's answer already names their profile picture (a
// short hash, the same one anyone in the server can see). That hash is kept here, and nothing else:
// no picture is copied or stored. The page asks this site for /avatar/<profile key>/<hash>, and the
// picture is fetched from Discord through the same proxy as README pictures, so Discord does not
// learn who is looking and the page never holds the member's Discord ID.

export const AVATAR_HASH = /^(?:a_)?[0-9a-f]{32}$/;

// Keep animated pictures as still PNGs. Other pictures may use WebP when
// explicitly supported, with the same dimensions and a PNG fallback.
export function avatarAddress(memberId, hash, accept = '') {
  const webp = !hash.startsWith('a_') && accept.split(',').some(token =>
    /^image\/webp(?:\s*;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?$/i.test(token.trim()));
  return `https://cdn.discordapp.com/avatars/${memberId}/${hash}.${webp ? 'webp' : 'png'}?size=128`;
}

// Keeps the member's current picture, or forgets it when they have none (the default Discord one).
// profileKey: the member's profile key (profile-identity.js), which the page's address uses.
export async function saveAvatar(db, memberId, profileKey, hash) {
  if (!db || !/^\d{1,25}$/.test(String(memberId || ''))) return;
  if (typeof hash === 'string' && AVATAR_HASH.test(hash) && /^[0-9a-f]{64}$/.test(String(profileKey || ''))) {
    await db.prepare(`INSERT INTO member_avatars (member_id, profile_key, avatar, updated) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
      ON CONFLICT(member_id) DO UPDATE SET profile_key = excluded.profile_key, avatar = excluded.avatar, updated = excluded.updated`)
      .bind(memberId, profileKey, hash, new Date().toISOString().slice(0, 10), memberId).run();
  } else {
    await db.prepare('DELETE FROM member_avatars WHERE member_id = ?').bind(memberId).run();
  }
}

// Map of member ID -> picture hash, for the requested members, or everyone if omitted.
export async function allAvatars(db, memberIds = null) {
  const avatars = new Map();
  if (!db || memberIds?.length === 0) return avatars;
  const select = 'SELECT member_id, avatar FROM member_avatars';
  const query = memberIds ? db.prepare(select + ' WHERE member_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(memberIds))
    : db.prepare(select);
  const { results } = await query.all();
  for (const row of results || []) if (AVATAR_HASH.test(String(row.avatar))) avatars.set(row.member_id, row.avatar);
  return avatars;
}

// Whose picture an address asks for: the member ID, or null when the address is not (or no longer)
// the current picture of a member who is in the catalog.
export async function avatarOwner(db, profileKey, hash) {
  if (!db) return null;
  const row = await db.prepare(`SELECT a.member_id FROM member_avatars a WHERE a.profile_key = ? AND a.avatar = ?
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = a.member_id)`).bind(profileKey, hash).first();
  return row ? row.member_id : null;
}

// The page's address for a member's picture.
export const avatarPath = (profileKey, hash) => `/avatar/${profileKey}/${hash}`;
export const AVATAR_ROUTE = /^\/avatar\/([0-9a-f]{64})\/((?:a_)?[0-9a-f]{32})$/;
