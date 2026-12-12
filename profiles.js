// What a member puts on their own page: a README, a list of projects, and the dated updates that
// sit with their introduction. (Their launches are in launch-posts.js.)
// Every write names the member from their session; nothing here trusts an id from the browser
// to say whose page is being changed.

import { find as findLinks } from 'linkifyjs';
import { labelFor } from './public-view.js';
import { MAX_README, README_VERSION, renderReadme, storedTree } from './readme.js';

export const MAX_PROJECTS = 12;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;

// Web addresses inside an update's text, so the page can make them links without parsing anything.
export function linkedUpdate(update) {
  const links = findLinks(update.body, 'url', { defaultProtocol: 'https' })
    .filter((link) => /^https?:\/\//i.test(link.href))
    .map(({ start, end, href }) => ({ start, end, href }));
  return links.length ? { ...update, links } : update;
}

// ---------- the page: README, the order of its sections, and who may see it ----------

// The parts of a page, in the order they come unless its owner says otherwise.
// The introduction carries the member's updates, as their entry in the directory does.
export const SECTIONS = ['readme', 'projects', 'launches', 'intro'];
// A stored or submitted order, if it is every section exactly once; otherwise null.
function layoutOf(value) {
  const order = Array.isArray(value) ? value : String(value || '').split(',');
  return order.length === SECTIONS.length && SECTIONS.every((name) => order.includes(name)) ? order : null;
}

export async function pageFor(db, memberId) {
  const row = await db.prepare('SELECT readme, tree, rendered, visibility, layout, revision FROM member_pages WHERE member_id = ?').bind(memberId).first();
  if (!row) return { readme: '', tree: [], visibility: 'sqs', layout: [...SECTIONS], revision: 0 };
  const tree = storedTree(row.tree, row.rendered, row.readme);
  return { readme: row.readme, tree, visibility: row.visibility === 'sqs' ? 'sqs' : 'private',
    layout: layoutOf(row.layout) || [...SECTIONS], revision: Number(row.revision) };
}

// { readme, visibility: 'sqs' | 'private', layout?: [section, ...], revision }. Revision 0 means the
// member has no page yet. Leaving the layout out keeps the order the page already has.
export async function savePage(db, memberId, input) {
  const readme = typeof input.readme === 'string' ? input.readme.replace(/\r\n?/g, '\n').trimEnd() : null;
  if (readme === null || readme.length > MAX_README) {
    return { status: 400, message: `A README can be up to ${MAX_README.toLocaleString('en-US')} characters.` };
  }
  if (!['sqs', 'private'].includes(input.visibility)) return { status: 400, message: 'Choose who can see your page.' };
  if (input.layout !== undefined && !layoutOf(input.layout)) return { status: 400, message: 'That order of sections could not be read. Reload and try again.' };
  if (!wholeNumber(input.revision, 0)) return conflict;
  const stored = input.revision > 0
    ? await db.prepare('SELECT readme, tree, rendered, layout FROM member_pages WHERE member_id = ?').bind(memberId).first() : null;
  // Changing only the order, or who can see the page, keeps the README's tree as it is.
  const tree = stored && stored.readme === readme && Number(stored.rendered) === README_VERSION
    ? stored.tree : JSON.stringify(renderReadme(readme).tree);
  const layout = (layoutOf(input.layout) || layoutOf(stored && stored.layout) || SECTIONS).join(',');
  const result = input.revision === 0
    ? await db.prepare(`INSERT INTO member_pages (member_id, readme, tree, rendered, visibility, layout)
        SELECT ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} ON CONFLICT(member_id) DO NOTHING`)
      .bind(memberId, readme, tree, README_VERSION, input.visibility, layout, memberId).run()
    : await db.prepare(`UPDATE member_pages SET readme = ?, tree = ?, rendered = ?, visibility = ?, layout = ?, revision = revision + 1
        WHERE member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
      .bind(readme, tree, README_VERSION, input.visibility, layout, memberId, input.revision, memberId).run();
  if (!changed(result)) return conflict;
  return { status: 200, page: await pageFor(db, memberId) };
}

// ---------- projects ----------

const MAX_PROJECT_URL = 2048;
// Older writes checked length before URL encoding. A single UTF-16 code
// unit in a path can expand to three percent-encoded UTF-8 bytes.
function projectURL(value) {
  if (typeof value !== 'string' || value.length > MAX_PROJECT_URL * 10) return null;
  try {
    const url = new URL(value.trim());
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Not a web address. */ }
  return null;
}

export function projectLinksFrom(text) {
  try {
    const links = JSON.parse(text);
    if (!Array.isArray(links) || links.length > 6) return [];
    return links.filter(link => typeof link?.label === 'string' && projectURL(link.url));
  } catch { return []; }
}

function readProject(row) {
  return { id: row.id, title: row.title, description: row.description, links: projectLinksFrom(row.links), revision: Number(row.revision) };
}

export async function projectsFor(db, memberId) {
  const { results } = await db.prepare('SELECT id, title, description, links, revision FROM member_projects WHERE member_id = ? ORDER BY id').bind(memberId).all();
  return results.map(readProject);
}

// { title, description, links: [address, ...] } checked, or { problem } saying why not.
function cleanProject(input, retained = []) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const description = typeof input.description === 'string' ? input.description.replace(/\r\n?/g, '\n').trim() : '';
  if (!title || title.length > 120 || description.length > 2000) {
    return { problem: 'Give the project a title (up to 120 characters) and a description of up to 2,000 characters.' };
  }
  if (!Array.isArray(input.links) || input.links.length > 6) return { problem: 'A project can have up to six links.' };
  const links = [];
  for (const value of input.links) {
    const url = projectURL(value);
    if (!url) return { problem: 'Use complete links that start with https:// or http://.' };
    if ((value.length > MAX_PROJECT_URL || url.length > MAX_PROJECT_URL) && !retained.some(link => link.url === url)) {
      return { problem: 'Use links up to 2,048 characters after URL encoding.' };
    }
    if (!links.some(link => link.url === url)) links.push({ label: labelFor(url), url });
  }
  return { title, description, links: JSON.stringify(links) };
}

export async function createProject(db, memberId, input) {
  const project = cleanProject(input);
  if (project.problem) return { status: 400, message: project.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  await db.prepare(`INSERT INTO member_projects (member_id, request_id, title, description, links)
    SELECT ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM member_projects WHERE member_id = ?) < ?
    ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(memberId, input.requestId, project.title, project.description, project.links, memberId, memberId, MAX_PROJECTS).run();
  const saved = await db.prepare('SELECT id FROM member_projects WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `A page can list up to ${MAX_PROJECTS} projects.` };
  return { status: 200, projects: await projectsFor(db, memberId) };
}

export async function changeProject(db, memberId, id, input, deleting) {
  const projectId = Number(id);
  if (!wholeNumber(projectId, 1)) return { status: 400, message: 'That project could not be found.' };
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_projects WHERE id = ? AND member_id = ? AND revision = ?').bind(projectId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    // Launches and asks that were about it stay, without a project link.
    await db.prepare('UPDATE member_launches SET project_id = NULL WHERE member_id = ? AND project_id = ?').bind(memberId, projectId).run();
    await db.prepare('UPDATE member_asks SET project_id = NULL WHERE member_id = ? AND project_id = ?').bind(memberId, projectId).run();
  } else {
    // Omitted links stay untouched. When editing a link list, allow a long
    // legacy URL only if it already belongs to this revision of this project.
    const keepLinks = input.links === undefined;
    const existing = Array.isArray(input.links) && input.links.some(value => typeof value === 'string' && value.length > MAX_PROJECT_URL)
      ? await db.prepare('SELECT links FROM member_projects WHERE id = ? AND member_id = ? AND revision = ?')
        .bind(projectId, memberId, input.revision).first() : null;
    const project = cleanProject(keepLinks ? { ...input, links: [] } : input, existing ? projectLinksFrom(existing.links) : []);
    if (project.problem) return { status: 400, message: project.problem };
    const saved = await db.prepare(`UPDATE member_projects SET title = ?, description = ?, links = COALESCE(?, links), revision = revision + 1
      WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
      .bind(project.title, project.description, keepLinks ? null : project.links, projectId, memberId, input.revision, memberId).run();
    if (!changed(saved)) return conflict;
  }
  return { status: 200, projects: await projectsFor(db, memberId) };
}

// ---------- updates ----------
//
// Short dated notes, shown with the member's introduction: numbered oldest first by whoever shows
// them, so deleting one closes the gap. Reading them is updatesFor in catalog-storage.js.

const UPDATE = 'SELECT seq AS id, day, body, revision, deleted FROM profile_updates';
const readUpdate = ({ deleted, ...update }) => linkedUpdate(update);
const updateText = (input) => (typeof input.text === 'string' ? input.text.replace(/\r\n?/g, '\n').trim() : '');
const tooLong = { status: 400, message: 'Write an update of 1 to 4,000 characters.' };

// { text, requestId }. The request id makes a retry of the same post harmless.
export async function postUpdate(db, memberId, input) {
  const body = updateText(input);
  if (!body || body.length > 4000) return tooLong;
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  await db.prepare(`INSERT INTO profile_updates (member_id, request_id, day, body)
    SELECT ?, ?, ?, ? WHERE ${NOT_OMITTED} ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(memberId, input.requestId, pacificDate.format(new Date()), body, memberId).run();
  const saved = await db.prepare(`${UPDATE} WHERE member_id = ? AND request_id = ?`).bind(memberId, input.requestId).first();
  if (!saved) return { status: 403, message: 'This entry is unavailable.' };
  if (Number(saved.deleted) || saved.body !== body) return { status: 409, message: 'An earlier version was posted. Reload to see it.' };
  return { status: 200, update: readUpdate(saved) };
}

export async function changeUpdate(db, memberId, id, input, deleting) {
  const updateId = Number(id);
  if (!wholeNumber(updateId, 1)) return { status: 400, message: 'That update could not be found.' };
  if (!wholeNumber(input.revision, 1)) return conflict;
  const body = deleting ? '' : updateText(input);
  if (!deleting && (!body || body.length > 4000)) return tooLong;
  const result = await db.prepare(`UPDATE profile_updates SET body = ?, deleted = ?, revision = revision + 1
    WHERE seq = ? AND member_id = ? AND revision = ? AND deleted = 0 AND ${NOT_OMITTED}`)
    .bind(body, deleting ? 1 : 0, updateId, memberId, input.revision, memberId).run();
  if (!changed(result)) return conflict;
  if (deleting) return { status: 200, ok: true };
  return { status: 200, update: readUpdate(await db.prepare(`${UPDATE} WHERE seq = ? AND member_id = ?`).bind(updateId, memberId).first()) };
}
