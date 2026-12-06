// Member-facing changelog shown once after login until dismissed for good (until `version` bumps).

export const CHANGELOG = {
  version: '2026-12-06',
  date: 'Dec 2026',
  title: 'What’s new on SQS Catalog',
  items: [
    {
      title: 'Welcome, Rogues',
      body: 'Members with the Rogue role can now sign in alongside Sidequesters.',
    },
    {
      title: 'Feed, Following, Saved & Starter',
      body: 'Browse Everyone, Following, and Saved in one stream, search the whole catalog with /, and track setup steps with the compact Starter card.',
      href: '/feed',
      link: 'Open Feed',
    },
    {
      title: 'Local',
      body: 'Share an optional one-line “Now” status, current city, and upcoming trips to spot city overlaps with other members.',
      href: '/local',
      link: 'Open Local',
    },
    {
      title: 'The Sidequest Times, Co-authors & Vouches',
      body: 'Read the weekly edition of launches and updates, invite up to 5 co-authors on a launch, and leave vouches on member pages.',
      href: '/times',
      link: 'Read The Times',
    },
    {
      title: 'Asks & Offers',
      body: 'One board for feedback, intros, collaborators, and offers — auto-expiring after 14 days so posts stay fresh.',
      href: '/asks',
      link: 'Open Asks',
    },
    {
      title: 'Networking & External Guests',
      body: 'List contacts and warm-intro wishlists, or nominate vetted external guests. Every guest requires moderator approval; guest sharing starts off and always obeys “Only you”.',
      href: '/guests',
      link: 'Open Guests',
    },
  ],
};

const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';

// Returns CHANGELOG if the member is not omitted and has not dismissed the current version yet, or null.
export async function unseenChangelog(db, memberId) {
  if (!db || !memberId) return null;
  const row = await db.prepare(`SELECT
    (SELECT version FROM changelog_seen WHERE member_id = ?) AS version,
    EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?) AS omitted`)
    .bind(memberId, memberId).first();
  if (!row || Number(row.omitted) || row.version === CHANGELOG.version) return null;
  return CHANGELOG;
}

// Records that the member dismissed the current changelog version (for good until `version` changes).
export async function dismissChangelog(db, memberId, version) {
  if (!memberId) return { status: 403, message: 'Sign in again.' };
  if (typeof version !== 'string' || version !== CHANGELOG.version) {
    return { status: 400, message: 'Unknown changelog version.' };
  }
  const result = await db.prepare(`INSERT INTO changelog_seen (member_id, version)
    SELECT ?, ? WHERE ${NOT_OMITTED}
    ON CONFLICT(member_id) DO UPDATE SET version = excluded.version`)
    .bind(memberId, version, memberId).run();
  if (!result || !result.meta || !Number(result.meta.changes)) {
    return { status: 403, message: 'This action is unavailable.' };
  }
  return { status: 200, dismissed: true, version };
}
