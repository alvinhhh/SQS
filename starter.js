// The starter checklist on Home: a few things that make a member easy to find and work with. Each
// step is worked out from what the member already did, so nothing is stored but whether they hid
// the list. It goes away by itself once every step is done.

export const FOLLOW_TARGET = 3;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';

// [id, label, where to do it]. `page` stands for the member's own page.
export const STEPS = [
  ['readme', 'Write a README on your page', 'page'],
  ['project', 'Add a project to your page', 'page'],
  ['status', 'Say what you are building now', '/local#me'],
  ['shipped', 'Post a launch or a progress update', '/launches#new'],
  ['asked', 'Post an ask or an offer', '/asks#new'],
  ['subjects', 'Choose your subject tags on your entry', '/'],
  ['following', `Follow ${FOLLOW_TARGET} members whose work you want to see`, '/'],
];

// { steps: [{ id, label, url, done }], done, total }, or null when the member hid it or did it all.
// One query; the follows step reads at most FOLLOW_TARGET rows instead of counting every follow.
export async function starterFor(db, memberId, pageUrl) {
  const row = await db.prepare(`SELECT
      EXISTS (SELECT 1 FROM member_pages WHERE member_id = ? AND readme <> '') AS readme,
      EXISTS (SELECT 1 FROM member_projects WHERE member_id = ?) AS project,
      EXISTS (SELECT 1 FROM member_status WHERE member_id = ? AND building <> '') AS status,
      (EXISTS (SELECT 1 FROM member_launches WHERE member_id = ?) OR EXISTS (SELECT 1 FROM profile_updates WHERE member_id = ? AND deleted = 0)) AS shipped,
      EXISTS (SELECT 1 FROM member_asks WHERE member_id = ?) AS asked,
      EXISTS (SELECT 1 FROM member_subjects WHERE member_id = ?) AS subjects,
      (SELECT COUNT(*) FROM (SELECT 1 FROM follows WHERE follower_id = ? LIMIT ${FOLLOW_TARGET})) AS following,
      EXISTS (SELECT 1 FROM starter_hidden WHERE member_id = ?) AS hidden`)
    .bind(...Array(9).fill(memberId)).first();
  if (!row || Number(row.hidden)) return null;
  const done = { ...row, following: Number(row.following) >= FOLLOW_TARGET };
  const steps = STEPS.map(([id, label, url]) => ({ id, label, url: url === 'page' ? pageUrl : url, done: Boolean(Number(done[id])) }));
  const count = steps.filter((step) => step.done).length;
  return count === steps.length ? null : { steps, done: count, total: steps.length };
}

// Hides the list for good (`hide: true`) or shows it again. A member being erased cannot hide it
// (that would write a new row about them), so the insert checks the omission list itself.
export async function hideStarter(db, memberId, hide, now = Date.now()) {
  if (hide) {
    await db.prepare(`INSERT INTO starter_hidden (member_id, created) SELECT ?, ? WHERE ${NOT_OMITTED}
      ON CONFLICT(member_id) DO NOTHING`).bind(memberId, now, memberId).run();
  } else {
    await db.prepare('DELETE FROM starter_hidden WHERE member_id = ?').bind(memberId).run();
  }
}
