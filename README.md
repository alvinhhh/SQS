<img src="assets/icon.svg" width="64" height="64" alt="">

# SQS Catalog

A members-only directory for a Discord server, built from its introductions channel: every member's
intro in full, searchable by subject, with their links and any contact details they chose to share.

- **Members only.** Visitors sign in with Discord, and the site asks Discord whether they have joined the
  server and, if you set one, whether they hold a particular role. Nothing is served until that passes.
- **Starts with you.** A signed-in member sees their own entry first, can add links and contact
  details to it (an entry shows at most six links, and the ones from the introduction stay), can remove
  their own age, school year or location for good, and then sees the people they are most likely to want to meet, then everyone else. The ranking comes from the [Jev API](https://docs.typesafe.ai),
  is worked out when the directory is updated, and each person only ever gets their own. They can save
  a "Top 5 peers" picture of the first five, drawn in their browser.
- **The data is not in this repository.** The directory is one JSON document in Cloudflare Workers KV,
  and the links and contact details members add to their own entries are in a small D1 database.
  This repo holds only the code and a set of fictional demo entries.
- **Delivery.** One Worker serves the plain HTML pages. Wrangler runs `npm run build` to
  produce the static assets in `.wrangler/site/`. A private Durable Object runs Jev matching.

## How it fits together

| Path | What it is |
| --- | --- |
| `worker.js` | Discord sign-in, the membership check, and the gate in front of everything else. |
| `public-view.js` | Decides what may leave the server: a page of summaries, or one person's details. |
| `public/index.html` | The directory page. |
| `public/profile.html`, `public/profile.js` | A member's page: README, projects and updates, with the editors for each. |
| `public/network.html`, `public/network.js` | Networking at `/network`: who members know, who they want to meet, and private intro requests. |
| `public/catalog-client.js`, `public/catalog-posts.js` | The posts module handles README trees, launch votes and update editors. The smaller client handles shared navigation (`mountNav()`) and API requests. Member content never enters the page as HTML. |
| `public/nav.css` | Shared styles for the five-place site navigation, global search box, and masthead switchers. |
| `profiles.js` | Storage and checks for pages, projects and updates. Every write belongs to the signed-in member. |
| `network.js` | Storage, grouping, wishlist matching and double opt-in intro requests for Networking. |
| `public/asks.html`, `public/asks.js` | The Asks & Offers board at `/asks`: short, auto-expiring posts for feedback, intros, collaborators and help. |
| `asks.js` | Storage, filtering and 14-day expiry for the Asks & Offers board. |
| `public/radar.html`, `public/radar.js` | Local at `/local` (alias `/radar`): live "Now" status board and opt-in city / travel overlap matching. |
| `radar.js` | Storage, region-preserving city normalization, trip validation, and overlap matching for Local. |
| `public/sunday.html`, `public/sunday.js` | The Sidequest Times at `/times` (alias `/sunday`): weekly edition auto-compiled from launches and updates. |
| `sunday-log.js` | Weekly issue grouping and summary compiler over existing launches, launch updates, and progress updates. |
| `readme.js` | Markdown to a short list of allowed tags and attributes, sent to the page as data. |
| `image-proxy.js` | Fetches README pictures on the reader's behalf, from signed addresses only. |
| `roles.js` | Reads operator-configured roles from `CATALOG_ROLES` (and `PREVIEW_ROLES` locally): moderators and Academy staff, each with a flair. Everyone with a role moderates. |
| `member-avatars.js` | Keeps the hash of a member's Discord profile picture at sign-in; pictures are served at `/avatar/<page key>/<hash>` through the image proxy. |
| `public/identity.css` | Shared styles for profile pictures, flairs, the Academy team strip and the Report control. |
| `moderation.js` | Reports, hidden posts and the moderation log. `notHidden()` is the SQL every feed uses to leave hidden posts out. |
| `organizer.js` | Community totals for the organizer view, counted only from what members can already see. |
| `public/organizer.html`, `public/organizer.js` | The organizer view at `/organizer`: totals and the report queue, for everyone with a role. |
| `feed.js` | The Feed, follows, saved posts and site-wide search, with the same visibility rules as each post's own page. |
| `starter.js` | Optional 7-step onboarding checklist computed from existing records and folded into `/api/feed`. |
| `changelog.js` | One-time member release changelog shown on login via `/api/me/nav` and permanently dismissed per version via `/api/me/changelog`. |
| `public/home.html`, `public/home.js` | Feed at `/feed` (alias `/home`): Everyone, Following and Saved, Starter checklist card, and site-wide search. |
| `guests.js`, `guest-board.js` | Hardened external guests: member nominations/cosigns, required moderator/staff approval, single-use 7-day expiring sign-in links, opt-in sharing, guest reach-outs, and guest board openings. |
| `public/guests.html`, `public/guests.js` | Member Guests tab at `/guests` (4th tab under Networking): requests, board, cosigns, links, moderator controls, and sharing settings. |
| `public/guest.html`, `public/guest.js` | Read-only external guest portal at `/guest` (separate `sqs_guest` cookie, `/gimg/` verified image proxy, zero Discord handles/comments). |
| `collab.js` | Co-authors on launches (invite, accept, leave) and vouches on member pages. |
| `public/login.html` | The sign-in page. |
| `public/privacy.html` | The privacy policy, served at `/privacy` without signing in. |
| `public/embed.png` | The picture shown when the site's link is pasted somewhere (1200×630). |
| `public/demo.json` | Fictional entries, shown until real data is synced. Also documents the data shape. |
| `scripts/data.mjs` | Pulls the directory out of KV and pushes it back (with checks and a backup). |
| `scripts/mesh.mjs` | Scores every pair of people with the Jev API and writes each person's ranking. |
| `scripts/forget.mjs` | Removes one person from the live record, every backup and the local copies. |
| `test/worker.test.mjs` | Tests for the gate. |

Sign-in asks Discord for a single permission (`guilds.members.read`), uses it once to check membership of
the server in `DISCORD_GUILD_ID` (and one of the comma-separated roles in `DISCORD_ROLE_ID`, when set), then discards the Discord
token. The visitor gets a signed cookie that lasts 24 hours, after which the check runs again, so someone
who leaves or loses the role keeps access for at most a day. The cookie also carries their Discord id,
which is how the server knows which entry is theirs, plus a random session id so signing out can revoke
that exact cookie. A stable Discord id decides whose entry is whose even after a rename; entries filed
without one stay read-only until they are linked to it. For a member with an entry, the hash of their
Discord profile picture from the same answer is kept in D1 (`member_avatars`) and shown with their name.

## Roles

Operator-configured roles live in the `CATALOG_ROLES` Worker secret (JSON mapping Discord IDs to
`{ "flair": "...", "group": "mod" | "staff" }`; see `.dev.vars.example`). No Discord IDs are committed
to public source. Everyone with a role is a moderator and sees `/organizer`. Display badges such as
Contributor do not grant a role. Academy staff have their own flair within the main directory.
They participate in "For you" and Top 5 with a 50% staff-to-staff discount.
The local preview (`npm run dev:preview`) gives fictional members stand-in roles through
`PREVIEW_ROLES`.

## Moderation and the organizer view

Any signed-in member can report a launch, a launch update, a progress update, an ask or offer, a
comment, a vouch or a README (`POST /api/me/reports`) that they can currently see. Moderators work the
queue at `/organizer`: reports are grouped by post with their reasons and notes, never with who sent
them, and excerpts from pages currently set to "Only you" stay hidden. Hiding a post
(`POST /api/mod/actions`) keeps it from everyone but its author, who sees a note; nothing is deleted,
and showing it again restores it as it was. Every action goes to `moderation_log`.

The same page shows moderators and staff community totals: members, posts per week, subjects,
asks, Networking, Local and the most upvoted recent launches. They are counted from what
any member can see, so pages set to "Only you", hidden posts and private intro requests stay out.

## Feed, search, following and saving

`/feed` (alias `/home`; `GET /api/feed` / `GET /api/home`) lists launches, launch updates, progress
updates and open asks and offers, newest first, read with the same visibility rules as their own pages.
"Following" narrows it to members the reader follows (`POST /api/me/follows` with a page key, from the
Follow button on a directory card or member's page); "Saved" to the posts the reader saved (`POST /api/me/bookmarks`).
Follows and saved posts are private to the member who made them; on their own page a member sees only
their follower and following counts. `GET /api/search` gives the best few of each kind: members (name,
Discord username, subjects), launches, open asks and offers, progress updates and projects.

## Co-authors and vouches

The author of a launch invites up to five co-authors by name (`POST /api/me/launches/<id>/coauthors`
with a page key, from the launch page). An invited member is named only after they accept
(`POST /api/me/coauthors`); then the launch shows them and is listed on their page as well. They can
leave, and the author can take anyone off; only the author edits. Members vouch for each other with a
short note on the other's page (`POST /api/me/vouches`), one a pair. The member it is about can take
any vouch off; vouches follow the page's "Only you" switch and can be reported and hidden.

## Scheduled upkeep

The Worker's `scheduled` handler runs hourly (`0 * * * *` in `wrangler.jsonc`). It removes expired
signed-out sessions, clears Local "Now" lines untouched for 30 days, and removes trips that ended more
than 30 days ago. It also wakes any pending Jev job that missed its initial alarm. In the local preview, open `/__preview/upkeep` to run it once.

## Against scraping

- Nothing is reachable without signing in. Search engines, web archives and AI crawlers that say who
  they are get "Not found." at every address but `robots.txt`; every response and page is marked
  `noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate`. `robots.txt` lets in
  Discord's link-preview fetcher (it sees the sign-in page like anyone else) and the big search
  engines (so they find nothing and drop even a bare address linked from elsewhere), and disallows
  everyone else. Archives that pose as a browser, such as archive.today, can only ever capture the
  sign-in and privacy pages. Keep Cloudflare's Always Online off: it sends pages to the Internet Archive.
- Data is only handed to the catalog page's own request. Opening a data address directly, calling it
  from another site, or fetching it with a plain script gets a 403.
- The list arrives 20 summaries at a time, searched and ordered on the server. A full intro and any
  contact details are fetched one person at a time, when a reader asks for them.
- Cloudflare applies approximate allowances of 90 list requests and 30 detail or edit requests a
  minute, separately at each location handling traffic. Going over either returns a 429 and logs the
  Discord account, which is the only visitor activity the Worker logs. Cloudflare's own per-request
  logs are switched off.
- What someone searches for, and whose entry they open, travels in a request header, never in an address.
- What is sent is trimmed to what the page shows: no dates, opt-out list or sync bookkeeping, nobody
  who opted out, nobody else's ranking, and no age, school year or location that its owner has removed. A Discord id goes out only as the address of that
  person's Discord profile, behind the "Add friend on Discord" link on their entry.

This raises the effort and leaves a trail. It cannot stop a signed-in member from copying what they
are allowed to read.

## Privacy

`public/privacy.html` describes what this code does with members' data. It is linked from the sign-in
page and the catalog, and it names an address for deletion requests. If you change how data is
collected, shown, matched, backed up or removed, change that page in the same commit. If you run your
own copy, rewrite it for your server.

A deletion request is one command:

```sh
npm run data:forget -- <Discord id>
```

With a Discord ID, the command first records and verifies the omission in D1. The Worker checks
this record on every directory read. A handle requires every directory copy to be readable and
the lookup to identify a single member before the command can record an omission.

The command removes the person from the live record and everyone's rankings, rewrites every backup
in KV without them, deletes what they added themselves from D1 and cleans the local working copy
and saved Jev scores. A production erasure also clears the local Wrangler emulator snapshots.
Unreadable copies are left intact. If any removal cannot be verified, the command exits
unsuccessfully and identifies the affected store. Repair the affected copy and rerun with the
same Discord ID. The verified omission stays in force during cleanup. The command cannot
reach their Discord messages, anything TypeSafe AI kept from scoring requests, or D1's own recoverable
history (7 days on the free plan, 30 on paid).

Run catalog maintenance from an up-to-date checkout. Pulls, pushes, erasures, removal sweeps
and matching on the real directory share a lock in Git’s common directory and a single lock
row in the destination D1 database. An interrupted command can leave a lock behind. Confirm
the owner has stopped on all maintenance hosts before clearing its lock. For D1, inspect
`SELECT token, started FROM catalog_maintenance` and delete only the row with the inspected
token. For the local lock, check the PID in the lock file named in the error. Rerun the
interrupted operation. D1’s do-not-list records also apply to reads, working copies and backups.

## Setup

Use a [Cloudflare](https://dash.cloudflare.com/sign-up) account and Node 22.13+ with built-in SQLite.

1. **Create a Discord application** at <https://discord.com/developers/applications>. Under **OAuth2**,
   copy the Client ID, reset and copy the Client Secret, and add two redirects:
   `http://localhost:8787/auth/callback` and `https://<your-site>/auth/callback`, then press
   **Save Changes**. No bot is needed.

   Discord matches these character for character. If sign-in ends on "Invalid OAuth2 redirect_uri",
   the address people are visiting is not in that list: check for `http` vs `https`, a trailing slash,
   or a different domain (a `workers.dev` address and a custom domain each need their own entry). The
   Worker logs the exact address it sent each time someone starts signing in.
2. **Install and sign in to Cloudflare.**
   ```sh
   npm ci
   npx wrangler login
   ```
3. **Create the private data stores** and paste the ids they print into `wrangler.jsonc`.
   ```sh
   npx wrangler kv namespace create DIRECTORY     # the directory itself
   npx wrangler d1 create sqs-catalog             # what members add to their own entries
   ```
   D1 stores the introductions saved through Discord, member edits, session revocations,
   and the derived scores and rankings for automatic matching.
4. **Set the server and the address.** In `wrangler.jsonc`, put your Discord server id in
   `DISCORD_GUILD_ID`, optionally one or more comma-separated required role ids in `DISCORD_ROLE_ID` (delete the line to let in
   every member), and your own domain in `routes`. The domain has to be on your Cloudflare account
   (its nameservers pointing at Cloudflare). To use the free `workers.dev` address instead, delete
   `routes` and `dev.host` and set `workers_dev` to `true`.
5. **Initialize D1 (recommended before upgrading an existing free-plan DB), add secrets, and deploy.**
   ```sh
   node scripts/print-d1-migration.mjs > /tmp/sqs-migrate.sql
   npx wrangler d1 execute sqs-catalog --remote --file=/tmp/sqs-migrate.sql
   npx wrangler secret put DISCORD_CLIENT_ID
   npx wrangler secret put DISCORD_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET      # any random string, 32+ characters: openssl rand -hex 32
   npx wrangler secret put CATALOG_ROLES       # JSON map of Discord ID -> { flair, group: "mod"|"staff" }
   npx wrangler secret put TYPESAFE_API_KEY   # Jev for Save to catalog
   npm run deploy
   ```

To run it locally, copy `.dev.vars.example` to `.dev.vars`, fill it in, and run `npm run dev`
(<http://localhost:8787>).

## Save an introduction from Discord

Enable User Install with the `applications.commands` scope on the existing Discord application.
Set `DISCORD_PUBLIC_KEY` (General Information) and `CATALOG_IMPORTER_ID` (the operator’s Discord user ID)
as Worker secrets. Deploy the Worker, then set the application’s Interactions Endpoint URL to
`https://<your-site>/discord/interactions`. Discord checks the signed endpoint when you save it.
Register the command with `node --env-file=.dev.vars scripts/register-command.mjs`. Open the printed
account-install link. In the configured introductions channel, open a message’s Apps menu and select
**Save to catalog**. An ephemeral reply confirms whether the message was saved. Only the configured
operator can save. The catalog groups selected messages by author and files their stated first name, age, school year,
location, links and contact details. It uses the Discord display name when the text does not identify
a first name. Topic names and related terms in the introduction feed the same subject filters as
the bulk directory. The Worker reads the saved text locally, so older selections get the same
treatment. After each save, Jev reviews any untagged selections and ranks the updated catalog. Curated identity fields
on an existing entry take precedence. Selections from an author with a recorded privacy choice are
declined. The matching job includes members added through this command using their subject tags. Selected introduction text is included unless the member has removed a privacy field.

### Automatic Jev matching

Apply the D1 schema above and set `TYPESAFE_API_KEY` as a Worker secret. The
`MATCH_REFRESH` binding uses a SQLite Durable Object. No public trigger endpoint or
running laptop is needed. For a first deployment with an existing local score cache,
`node scripts/seed-matches.mjs` reports how many comparisons are still current.
Add `--write` once to initialize an empty score table. Only combined scores, reason
codes and input fingerprints are uploaded. Run this before accepting new saves.

A save records a pending job in the same D1 transaction as the introduction. Repeating
the command for an existing message also requests a refresh. The private Discord reply
reports the save and the queue separately. Rapid saves can share one refresh.
Jev suggests up to four initial subjects on pending introductions. Member choices
(including an empty set) and previous reviews take precedence. The job scores changed
pairs in groups of at most 24, saves completed work across retries, and recalculates
all members’ lists using the same ranking function as `data:mesh`. A single transaction
publishes the results after checking the roster revision and maintenance lock.
Unchanged lists stay in the bulk snapshot. A changed list can refer to a position
in the same member’s original list when both the member ID and reason agree.
The reader only loads the requesting member’s changes for the exact bulk snapshot.
Repeating a save with the same results leaves open directory pages usable.
Pulls and coverage checks include published matches. Manual pushes still use the
working copy. Pull before editing it.

If an alarm fails, it backs off and hourly upkeep recovers a missed wake. Check
`SELECT EXISTS(SELECT 1 FROM catalog_meta WHERE key='match_pending') AS pending,
(SELECT COUNT(*) FROM member_matches) AS changed_lists` for progress. Zero changed
lists can mean every result already matches. Use `npm run data:check` for
coverage across all members. A full erasure
clears the derived cache and published overlay. The manual rankings stay available
until the next refresh. Large score files and new backups are compressed with a
checksum. The maintenance commands also read older plain JSON.

### Tags a member chooses

The catalog chooses an entry's first subject tags (from the bulk import, `--retag`, or the review
of saved introductions). On their own entry, a member can use **×** beside a tag to remove it or **+**
to choose another. Members can choose up to four tags from the list in `introduction-fields.js`. The choice is saved in D1
(`member_subjects`, via `POST /api/me/subjects`) and applied on top of the directory wherever an
entry is read: the list, its subject filters, profiles and launch bylines. From then on it is the
member's: `data:mesh -- --retag` skips them, `data:tags` no longer lists them for review, and the
matching job scores them with their chosen tags. Full removal deletes the row.

## Member pages

Listed members’ names link to their profiles by default. Choosing **Only you** hides the page and its links from other members.
Members can set up and manage their own page from **Edit my profile** in the directory. The page
includes a GitHub-style profile README, projects, launches, and the introduction with its updates.

- **README.** Markdown, with the small set of HTML a GitHub README leans on (`align`, picture
  sizes, `<details>`, `<kbd>`). `readme.js` parses it when it is saved, keeps only the tags and
  attributes on its list, and stores the result as a tree of plain data. The page builds its own
  elements from that tree, so nothing a member types reaches a browser as HTML. Up to 10,000
  characters and 40 pictures.
- **Pictures go through the Worker.** A README's pictures are served from `/img/...` on this site.
  The Worker fetches the real address with no cookies, referrer or reader details, accepts only
  picture types up to 5 MB, follows at most three redirects (each held to the same rules: public
  https hosts only), and serves SVGs sandboxed with `Cache-Control: no-store`. Addresses are signed
  with `SESSION_SECRET` over the owning page, launch, or author-only preview, expire within two
  weeks, and recheck live session revocation, omissions, moderation hides, and “Only you”
  visibility on every request, so previously issued image URLs stop working immediately when hidden
  or revoked. Cloudflare's edge keeps
  a copy for a day. `IMAGE_LIMITER` rations how many a member can have fetched per minute.
- **Projects.** Up to twelve, each with a title, a description and up to six links. New links
  can be up to 2,048 characters after URL encoding. Editing only a title or description
  preserves existing links, including longer ones saved before that check.
- **Updates.** Short notes that belong to the introduction, shown the same way on the page and in
  the member's directory entry: an italic `updates: 10/1/26, 11/1/26` line above the introduction,
  then `update #1 (10/1/26) - text` below it, oldest first. Plain text with links, numbered and
  dated (Pacific time) by the site. Deleting one blanks its text, keeps an empty row so a retried
  post cannot restore it, and renumbers the rest.
- **Launches.** Longer posts, in the manner of Launch YC: a title, a one-line tagline and a body
  written in the same Markdown as a README (same renderer, same picture rules), optionally about
  one of the member's projects. A member's launches are listed on their page and under the
  project they are about; everyone's are listed together, newest first, at `/launches`, and each
  opens in full at `/launches#<id>`, with the links of the project it is about beside it. Up to
  50 a member. Editing keeps the posting date. The page can be searched: by words in a title,
  tagline or body, by project name, and by author's name. Each row leads with its upvote control (an
  up-caret over the count, as on Launch YC) in the narrow column, and carries the project it is
  about, the date, its author's subjects, and the author's name and Discord username.
- **Updates to a launch.** Its author can add dated updates below it afterwards, in the same
  `update #1 (10/1/26) - text` form as on an introduction. A launch with updates shows the latest
  beside its own date: `11/27/26 (updated 11/29/26)`.
- **Upvotes.** A member with an entry can upvote any launch but their own, once, and take it back.
  Only the count is shown, never who. The Launches page can be ordered newest first or most
  upvoted first.
- **Videos.** In a launch, the address of a YouTube video or a Google Drive file on a line of its
  own becomes a player. Only the video's id is stored; the page builds the player's address
  itself. Nothing loads from YouTube or Google until the reader presses play: before that it is a
  still (YouTube's, fetched through the Worker like any picture) and a button. The page's CSP
  allows frames from `www.youtube-nocookie.com` and `drive.google.com` and nowhere else.
- **Order.** The member arranges the four sections (README, projects, launches, introduction) with
  Move up and Move down; every reader sees the page in that order.
- **Who can see it.** Each page has a switch: SQS members, or only its owner. "Only you" hides the
  README, projects, launches and updates everywhere, including the Launches page and the update
  dates in the directory. Nothing is readable without signing in, and every response is marked
  `noindex`.

Pages, projects, launches (with their updates and upvotes) and updates live in D1 and survive bulk imports. They are not searched by the
directory or sent for matching. The tables and columns they need are created on first use
(`ensureCatalog` in `catalog-storage.js`); nothing has to be run by hand, and nothing existing is
changed. Page addresses use a hashed member key after the `#`, so which page someone opens is not
in any address the server receives.

### Local preview without account access

```sh
npm ci
npm run dev:preview
```

Open <http://localhost:8787>. This preview requires Node 24+ for built-in SQLite.
It runs the actual Worker and frontend through a local-only Node adapter, using fictional demo
members with a sample README, projects and updates. The yellow banner lets you switch members to try owner and
reader views. Sample resource links point to the service homepages, not actual shared documents.
Edits persist in git-ignored `private/preview.sqlite`; remove that disposable file while the server
is stopped to reset it. This command never reads Cloudflare credentials, contacts Discord, or writes
to a cloud database. It rejects foreign Host/Origin headers and cross-site requests. The adapter binds to the loopback interface and is not part of the deployed Worker.

`npm run dev` still starts Wrangler with real Discord sign-in and local Cloudflare emulators.

## Updating the directory

```sh
npm run data:pull     # KV -> private/directory.json
npm run data:tags     # private list of new or changed saved introductions awaiting tag review
# For each, use its projects, work and stated interests to choose up to four catalog subjects:
# npm run data:tags -- <comma-separated-message-ids> "Astronomy" "AI"
# edit private/directory.json for any bulk import changes
npm run data:mesh -- --retag  # review up to four subject tags and refresh peer rankings (needs TYPESAFE_API_KEY in .env)
npm run data:push     # checks the file, backs up the previous version in KV, uploads
npm run data:check    # read-only verification of live ranking & tag-review coverage
```

**Removing age, school year and location.** A member can remove any of the three from their own
entry. It is permanent: the site stops showing it at once, they cannot undo it themselves, and the
words are then deleted from the stored directory and its backups.

For the removal to reach the text of an intro, each entry carries `cuts`: the exact words that state
the age, the school year or the place, and what goes in their place (usually nothing).

```json
"intro": "Hey, I'm Maya, 17, a junior, from Toronto. I build things.",
"cuts": {
  "age": [[", 17", ""]],
  "grade": [[", a junior", ""]],
  "location": [[", from Toronto", ""]]
}
```

A key that joins kinds with `+` (`"age+location"`, `"age+grade+location"`, always in that order)
holds the wording for when those are removed together, where the separate pieces overlap or would
not read right side by side. `data:push` refuses a real entry that has an age or a location but no
`cuts` for it, checks that every labelled piece is in the intro exactly once, and checks that no
combination of removals can leave a removed kind's words standing.

When a field appears only under a name, use an empty list such as `"grade": []` to say it
has no words in the introduction. If a removed field has no labels, the site withholds the
introduction and maintenance stops before rewriting that copy. Check the original wording,
add the missing labels and rerun the removal.

How a removal travels:

1. The member presses Remove and confirms. The Worker records it in D1 with their additions
   (`additions.hide`). That record only ever grows. From then on the Worker leaves the detail out
   under the name, out of the intro and out of search. If the record cannot be read, every age,
   school year and location is left out for everyone rather than show one that someone removed.
2. `npm run data:removals` deletes the words: it rewrites the stored directory and every backup
   without them, and the working copy in `private/` too. `data:pull` and `data:push` do the same for
   the copy they handle, so the words never come onto this computer after a removal and are never
   uploaded again. Run `data:removals` whenever you want removals made physical between updates.
3. A rewritten entry has no `cuts` any more (they quoted the removed words). What can still be
   removed later is kept as `texts`: the intro as it reads with each remaining combination gone.
4. The record in D1 stays, so a later sync from Discord cannot bring the detail back.

Messages saved through the Discord command are not labelled, so a removal deletes the member's
saved messages rather than leave unmarked text standing.

`data:mesh` asks Jev six things about each pair of people: how specific the overlap in their interests
is, whether each is someone the other says they want to meet (asked in both directions), whether each
could help with what the other is doing (both directions), and whether they share a pastime. A
person's ranking weights what they asked for and the specific overlap most. A pair can gain up to
8 points on a 100-point scale when one person can help the other across different topics.
Peers with above-average inbound scores receive a proportional ranking discount. Staff-to-staff scores are halved.
The scoring request includes tags, bulk introduction text after removals, and saved introduction text only when the member has no privacy removals.
For you cards show a private match reason when one of the six cached answers gives a clear signal. Each pair is scored
once, so a first run on N people makes N×(N−1)/2 requests and later runs only cover new or edited
entries. Without it the site works the same, just without the "For you" order.

`private/` is git-ignored. The live site picks up a push on the next page load. An entry can carry an
optional `"badge"`, a short label such as `"Academy Staff"` that is shown next to the name and can be
searched for. A `"Contributor"` badge also appears on profiles and bylines. It grants no
moderation or organizer permissions. A configured role takes precedence on bylines.
The badge is never sent to Jev. Add `-- --local` to either
command to work against the local store that `npm run dev` reads.

## Tests

After cloning, run `git config --local core.hooksPath .githooks` to enable the pre-commit check.
It checks staged files for local configuration, profile exports in `public/`, and changes to the
fictional demo records. Rankings can change among the existing demo profiles. If you already use
custom hooks, call `node scripts/check-publication.mjs` from your existing pre-commit hook.

```sh
npm test
```

The browser fixtures use a temporary local HTTP server, fictional data and an isolated
Chromium profile. Set `CHROME_PATH` if Chrome or Chromium is installed elsewhere.
The Worker smoke test uses workerd, SQLite, signed test interactions and simulated
outbound services. The scale run adds one person to a 169-member catalog and
checks the published lists and a repeated save. Neither test needs live credentials.

```sh
npm run test:runtime
npm run test:runtime -- --scale
npm run test:browser
BENCH_WIDTH=320 BENCH_CPU=3 BENCH_KBPS=1800 npm run test:browser
BENCH_POSTS=100 npm run test:browser -- --extended
npm run bench:search -- --check
```

### Performance measurements

Use the same Node and browser versions and run one measurement at a time.
Use `npm run --silent <command> -- --json` for machine-readable results.

| Command | Measurement |
| --- | --- |
| `npm run bench` | API p50/p95, CPU, memory, database calls, bytes consumed from the KV fixture and compressed JSON sizes |
| `npm run bench:worker` | Latency and response sizes for the same 16 routes with a bundled Worker and local D1 and KV |
| `npm run bench:startup` | Initialization of a minified Worker bundle in fresh Node processes |
| `npm run bench:matches` | Ranking time, score cache size, exact agreement, comparisons and stored list bytes for one new member |
| `npm run bench:pictures` | Cached image response latency, bytes consumed before headers and memory while streaming |
| `npm run bench:browser` | Time to first results, paint, layout shift, browser work, heap, requests and compressed body bytes for six navigations |
| `npm run bench:search` | Time from pressing Enter to the request and the empty result across all six search boxes |

`BENCH_ROUNDS` controls repetitions. `BENCH_MEMBERS` changes the API and matching
fixtures. `BENCH_POSTS` sets the size of the Asks board. Add `-- --extended` to
the browser run to cover Network, Local, Times and a discussion. The browser
checks include scrolling the full directory and reopening unfinished forms.
Set `BENCH_REBUILD=1` to exercise legacy Markdown records without stored trees.
Only the in-process Node benchmark reports server CPU and heap. The local
Worker runs in a separate process.
The browser defaults to 390 pixels wide, 70 ms simulated round-trip
delay and 5 ms per storage call. Set `BENCH_WIDTH`, `BENCH_RTT`, `BENCH_DB_MS`,
`BENCH_CPU` (slowdown factor) and `BENCH_KBPS` to vary those conditions.
Image responses in the browser use small placeholders. The picture benchmark
measures larger bodies separately. These local measurements exclude live
Cloudflare routing, billing, real Discord image sizes and Jev service latency.

Only versioned code and styles have a long browser cache lifetime. HTML and member
responses use `no-store`. A warm Worker still checks the KV digest and D1 revision
on each directory read. If either changes it reloads the full snapshot, including
the current privacy choices. A KV value from before digest metadata was introduced
remains readable, with the full body read until the next directory publish.
