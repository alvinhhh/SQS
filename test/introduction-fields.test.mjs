import { matchProfile } from '../scripts/match-score.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { introductionFields, reviewedSubjects } from '../introduction-fields.js';
import { includeMessages } from '../catalog-storage.js';
import { withoutOmissions } from '../omissions.js';
import { listView, detailView } from '../public-view.js';

test('Business is a searchable subject for explicit interests and commercial work', () => {
  const base = { students: [] };
  const rows = ['Interests: Business, Design', 'I work on go-to-market strategy.', 'I build robots at a startup.']
    .map((intro, i) => ({ member_id: String(i + 1), message_id: String(i + 10), username: 'member' + i, intro }));
  const roster = includeMessages(base, rows);
  const page = listView(roster, {}, { subject: 'Business' }).build();
  assert.equal(page.matched, 2);
  assert.ok(page.entries.every(member => member.subjects.includes('Business')));
  assert.ok(!roster.students[2].subjects.includes('Business'));
  assert.ok(reviewedSubjects('I study business.', ['Finance', 'Marketing', 'Startups', 'Design']).includes('Business'));
});

test('files a self-introduction under the catalog subjects with stated facts and contacts', () => {
  const parsed = introductionFields("Hello, I’m Dani, 16, based in Montréal! I build quadcopters and embedded systems. " +
    "I am in 10th grade. I enjoy music. My email is hello@example.org.\nhttps://example.org\nGitHub: github.com/example\nInstagram: @example");
  assert.equal(parsed.name, 'Dani');
  assert.equal(parsed.age, 16);
  assert.equal(parsed.location, 'Montréal');
  assert.equal(parsed.grade, 'Grade 10');
  assert.deepEqual(parsed.subjects, ['Robotics','Hardware','Music']);
  assert.deepEqual(parsed.links.map(l => l.label), ['example.org','GitHub']);
  assert.deepEqual(parsed.contact, [{label:'Email',value:'hello@example.org'}, {label:'Instagram',value:'@example'}]);
});

test('reads field labels, first-person language and separate message paragraphs', () => {
  const facts = introductionFields('Name: Léa\nAge: 18\nLocation: Lyon\nGrade: 12\nSubjects: Design, History');
  assert.deepEqual([facts.name,facts.age,facts.location,facts.grade], ['Léa',18,'Lyon','Grade 12']);
  assert.deepEqual(facts.subjects,['Design','History']);
  const intro = introductionFields("hey, i'm alex, 17, from utah.\n\nI just turned 17! I don’t work in finance but I’m interested in film.");
  assert.deepEqual([intro.name,intro.age,intro.location,intro.subjects],['alex',17,'utah',['Film']]);
  assert.equal(introductionFields("I'm a high school senior based in Toronto.").location, 'Toronto');
  assert.equal(introductionFields("I'm Ren. I live in Reno. Call me at +1 202-555-0123.").name,'Ren');
  assert.equal(introductionFields("I'm building an app!").name,null);
});

test('leaves school years, other people and incidental numbers out of personal fields', () => {
  const facts = introductionFields("I'm learning software engineering. My sister is 15 and lives in Seattle. " +
    "My team is based in Oslo. I've mentored 17 people. I graduate in 2028. My mentor's email is mentor@example.org.");
  assert.deepEqual([facts.name,facts.age,facts.location,facts.grade,facts.contact], [null,null,null,null,[]]);
  assert.equal(introductionFields("I'm 18 months into this project.").age,null);
  assert.equal(introductionFields("I'm 17. I am 19.").age,null);
  assert.deepEqual(introductionFields('https://robotics.example.org/my-hardware\ncontact@example.org').subjects,[]);
  assert.equal(introductionFields("I'm from a family of engineers.").location,null);
});

test('keeps at most four subjects, preferring the ones a person says most', () => {
  const intro = "I'm Sam. I love robotics. Robots are my main thing. I'm into startups. " +
    'I build hardware. My PCBs are messy. I play piano. I play guitar too. I do math competitions. I enjoy coding.';
  assert.deepEqual(introductionFields(intro).subjects, ['Robotics','Startups','Hardware','Music']);
  const rows = [{member_id:'7',message_id:'71',username:'sam',name:'Sam',posted:'2026-01-01',intro}];
  const reviewed = {students:[{id:'7',name:'Sam',subjects:['Film','Writing','Art'],intro:'x',messageIds:[]}]};
  assert.deepEqual(includeMessages(reviewed,rows).students[0].subjects, ['Film','Writing','Art','Robotics']);
});

test('old and split saved messages are filed without overwriting reviewed profiles', () => {
  const rows = [
    {member_id:'10',message_id:'51',username:'demo',name:'Screen Name',posted:'2026-01-01',intro:"Hello, I'm Rémy, 17, from Lyon."},
    {member_id:'10',message_id:'52',username:'demo',name:'Screen Name',posted:'2026-01-02',intro:'I enjoy art and robotics. https://example.org'},
  ];
  const base = {students:[]};
  const merged = includeMessages(base,rows);
  const page = listView(merged,{}, {subject:'Robotics'}).build();
  assert.equal(page.matched,1);
  assert.deepEqual([page.entries[0].name,page.entries[0].age,page.entries[0].location],['Rémy',17,'Lyon']);
  assert.ok(page.entries[0].links.some(l=>l.url==='https://example.org/'));
  assert.equal(detailView(merged,{},0).build().intro,rows.map(r=>r.intro).join('\n\n'));
  const reviewed = {students:[{id:'10',name:'Reviewed',age:null,location:null,subjects:['Robotics'],intro:'Reviewed text',messageIds:['51']}]};
  const combined = includeMessages(reviewed,rows);
  assert.equal(combined.students[0].name,'Reviewed');
  assert.equal(combined.students[0].age,null);
  assert.deepEqual(combined.students[0].subjects,['Robotics','Art']);
  assert.equal(reviewed.students[0].messageIds.length,1);
  const withheld = includeMessages(base,rows.map(r=>({...r,removed:'["age"]'})));
  assert.equal(withheld.students[0].age,null);
  assert.equal(matchProfile(merged.students[0]).intro, rows.map(row => row.intro).join('\n\n'));
  assert.equal(matchProfile(withheld.students[0]).intro, '');
  assert.equal(matchProfile(combined.students[0]).intro, reviewed.students[0].intro + '\n\n' + rows[1].intro);
  assert.equal(matchProfile(reviewed.students[0]).intro, reviewed.students[0].intro);
  assert.equal(includeMessages({students:[],optOut:['10']},rows).students.length,0);
});

test('re-tagging keeps supported reviewed labels and gives explicit interests priority', () => {
  const earlier = ['Music', 'Design', 'Art', 'Writing'];
  const next = reviewedSubjects('I love robotics. I build robots. I play guitar.', earlier);
  assert.equal(next.length, 4);
  assert.ok(next.includes('Robotics') && next.includes('Music'));
  assert.deepEqual(reviewedSubjects('I love robotics. I build robots. I play guitar.', next), next);
  assert.deepEqual(reviewedSubjects('I am learning SQL.', []), ['Databases']);
  assert.deepEqual(reviewedSubjects('Hello there.', []), []);
});

test('saved-message members receive their own rankings without copying their text into the bulk import', () => {
  const bulk = { students: [{ id: '1', subjects: ['Robotics'], intro: 'I build robots.', matches: ['2'] }],
    messageMatches: { '2': ['1', '3'], '3': ['2'] } };
  const rows = ['2','3'].map(id => ({ member_id: id, message_id: '1' + id, intro: 'I build coding agents.', posted: '2026-01-01' }));
  const roster = includeMessages(bulk, rows);
  assert.deepEqual(roster.students[1].matches, ['1','3']);
  assert.deepEqual(roster.students[1].subjects, ['AI','Software Engineering']);
  assert.equal(roster.students[1].intro, '');
  assert.ok(listView(roster, { id: '2' }).build().canRank);
  assert.equal(bulk.students.length, 1);
  const clean = withoutOmissions(bulk, ['2']);
  assert.deepEqual(clean.students[0].matches, []);
  assert.deepEqual(clean.messageMatches, { '3': [] });
  assert.equal(includeMessages(clean, rows).students.length, 2);
});

test('selected introductions use reviewed project tags until their source messages change', () => {
  const base = { students: [] };
  const row = { member_id: '7', message_id: '12', intro: 'I love AI and music.', posted: '2026-01-01',
    tag_review: JSON.stringify({ messages: ['12'], subjects: ['Astronomy', 'AI'] }) };
  const subjects = (rows, doc = base) => includeMessages(doc, rows).students[0].subjects;
  assert.deepEqual(subjects([row]), ['Astronomy', 'AI']);
  assert.deepEqual(subjects([{ ...row, tag_review: 'invalid' }]), ['AI', 'Music']);
  assert.deepEqual(subjects([{ ...row, removed: '["age"]' }]), []);
  const extra = { ...row, message_id: '13', intro: 'I build robots.', tag_review: null };
  assert.deepEqual(subjects([row, extra]), ['AI', 'Music', 'Robotics']);
  extra.tag_review = JSON.stringify({ messages: ['12', '13'], subjects: ['Astronomy', 'Robotics'] });
  assert.deepEqual(subjects([row, extra]), ['Astronomy', 'Robotics']);
  assert.deepEqual(subjects([extra]), ['Robotics']);
});
