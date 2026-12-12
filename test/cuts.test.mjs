import test from 'node:test';
import assert from 'node:assert/strict';
import { cutProblems } from '../scripts/cuts.mjs';
import { applyRemovals, removalsFrom } from '../scripts/removals.mjs';
import { detailView, introWithout, listView, marksOn } from '../public-view.js';

const INTRO = "Hey, I'm Maya, 17, a junior, from Toronto. I build things.";
const CUTS = { age: [[', 17', '']], grade: [[', a junior', '']], location: [[', from Toronto', '']] };
const maya = (cuts, extra = {}) => ({ id: '1', name: 'Maya', age: 17, location: 'Toronto', intro: INTRO, cuts, ...extra });
const problems = (student, isDemo = false) => cutProblems(student, 'Maya', isDemo);

test('labels have to point at words that are in the intro exactly once', () => {
  assert.deepEqual(problems(maya(CUTS)), []);
  assert.match(problems(maya({ ...CUTS, age: [[', 71', '']] }))[0], /not in the intro/);
  assert.match(problems(maya({ ...CUTS, age: [[',', '']] }))[0], /more than once/);
  assert.match(problems(maya({ ...CUTS, age: [', 17'] }))[0], /pairs/);
  assert.match(problems(maya({ ...CUTS, name: [['Maya', '']] }))[0], /not age, grade, location/);
  // Combinations are written in one order only.
  assert.match(problems(maya({ ...CUTS, 'location+age': [[', 17, a junior, from Toronto', '']] }))[0], /in that order/);
  assert.match(problems(maya('age'))[0], /must be an object/);
});

test('whatever combination is removed, no labelled words of it may be left standing', () => {
  // " 17," and ", a junior" share a comma, so removing both needs wording of its own.
  const overlapping = { age: [[' 17,', '']], grade: [[', a junior', '']], location: [[', from Toronto', '']] };
  const found = problems(maya(overlapping));
  assert.equal(found.length, 2);   // age with grade, and all three
  assert.match(found[0], /removing age and grade together would leave ", a junior" \(grade\) in place; add a "cuts\.age\+grade" piece/);
  assert.match(found[1], /removing age and grade and location together/);
  // The wording for two kinds also serves when a third is removed with them.
  assert.deepEqual(problems(maya({ ...overlapping, 'age+grade': [[' 17, a junior', '']] })), []);
  // A combined piece that does not reach both pieces does not count.
  assert.match(problems(maya({ ...overlapping, 'age+grade': [['17, a', '']] }))[0], /would leave/);
  // Two pieces of the same kind must not overlap each other.
  assert.match(problems(maya({ ...CUTS, age: [[', 17', ''], ['17, a', 'a']] }))[0], /overlap/);
  // Even a field with no words of its own can have a combined override.
  assert.match(problems(maya({ age: CUTS.age, location: [], 'age+location': [[' 17', '']] }))[0], /would leave/);
});

test('a real entry with an age or location must be labelled; demo entries need not be', () => {
  const unlabelled = maya(undefined);
  assert.equal(problems(unlabelled).length, 2);
  assert.match(problems(unlabelled).join(' '), /has an age.*has a location/);
  assert.deepEqual(problems(unlabelled, true), []);
  // An empty list says "no words state it", and that is enough.
  assert.deepEqual(problems(maya({ age: [], location: [] })), []);
  assert.deepEqual(problems({ id: '2', name: 'Lukas', intro: 'I like maps.' }), []);
});

test('taking words out leaves no doubled space or emptied line, and touches nothing else', () => {
  const read = (intro, cuts, kinds) => introWithout({ intro, cuts }, kinds);
  assert.equal(read('I am 17 and I  build things.', { age: [['17 and ', '']] }, ['age']), 'I am I  build things.');
  assert.equal(read('First. I live in Toronto. Last.', { location: [['I live in Toronto.', '']] }, ['location']), 'First. Last.');
  assert.equal(read('One\nI live in Toronto.\nThree', { location: [['I live in Toronto.', '']] }, ['location']), 'One\nThree');
  assert.equal(read('One\n\nI live in Toronto.\n\nThree', { location: [['I live in Toronto.', '']] }, ['location']), 'One\n\nThree');
  assert.equal(read('I am Maya, from Toronto\nNext', { location: [[', from Toronto', '']] }, ['location']), 'I am Maya\nNext');
  assert.equal(read('17. Building things.\n  - indented stays', { age: [['17.', '']] }, ['age']), 'Building things.\n  - indented stays');
  // A replacement that looks like a pattern is put in as written.
  assert.equal(read('I am 17 now.', { age: [['17', '$&$1']] }, ['age']), 'I am $&$1 now.');
});

test('every combination of the three reads right, using combined wording where it is given', () => {
  const read = (kinds, cuts = CUTS) => introWithout({ intro: INTRO, cuts }, kinds);
  assert.equal(read([]), INTRO);
  assert.equal(read(['age']), "Hey, I'm Maya, a junior, from Toronto. I build things.");
  assert.equal(read(['grade']), "Hey, I'm Maya, 17, from Toronto. I build things.");
  assert.equal(read(['location']), "Hey, I'm Maya, 17, a junior. I build things.");
  assert.equal(read(['age', 'grade']), "Hey, I'm Maya, from Toronto. I build things.");
  assert.equal(read(['grade', 'location']), "Hey, I'm Maya, 17. I build things.");
  assert.equal(read(['location', 'grade', 'age']), "Hey, I'm Maya. I build things.");
  // Combined wording goes in first; pieces it covers are left out, the others still apply.
  const combined = { age: [[' 17,', ''], [' at 16', '']], grade: [[', a junior', '']], 'age+grade': [[', 17, a junior', ' (a student)']] };
  const intro = "I'm Maya, 17, a junior. I started at 16.";
  assert.equal(introWithout({ intro, cuts: combined }, ['age']), "I'm Maya, a junior. I started.");
  assert.equal(introWithout({ intro, cuts: combined }, ['age', 'grade']), "I'm Maya (a student). I started.");
});

test('a removal is made permanent in the stored copy: the words and their labels go', () => {
  const doc = { students: [maya(CUTS, { id: '42' }), maya(CUTS, { id: '7', name: 'Kenji' })] };
  assert.equal(applyRemovals(doc, new Map([['42', ['age']], ['99', ['age']]])), 1);
  const [mine, other] = doc.students;
  assert.equal(mine.intro, "Hey, I'm Maya, a junior, from Toronto. I build things.");
  assert.deepEqual([mine.age, mine.location, mine.cuts], [null, 'Toronto', undefined]);
  // Nothing in what is kept still says the age.
  assert.doesNotMatch(JSON.stringify(mine), /17/);
  // What can still be removed is kept as whole texts, one for each combination.
  assert.deepEqual(mine.texts, {
    grade: "Hey, I'm Maya, from Toronto. I build things.",
    location: "Hey, I'm Maya, a junior. I build things.",
    'grade+location': "Hey, I'm Maya. I build things.",
  });
  assert.deepEqual(cutProblems(mine, 'Maya', false), []);
  // Nobody else is touched, and doing it again changes nothing.
  assert.deepEqual(other, maya(CUTS, { id: '7', name: 'Kenji' }));
  assert.equal(applyRemovals(doc, new Map([['42', ['age']]])), 0);

  // The site reads the rewritten entry the same way as before, with the record of the removal still there.
  const choices = new Map([['42', ['age']]]);
  const shown = () => listView(doc, { id: '1' }, { sort: 'new' }, choices).build().entries.find((entry) => entry.name === 'Maya');
  assert.deepEqual([shown().age, shown().excerpt], [null, "Hey, I'm Maya, a junior, from Toronto. I build things."]);
  choices.set('42', ['age', 'location']);
  assert.deepEqual([shown().location, shown().excerpt], [null, "Hey, I'm Maya, a junior. I build things."]);
  assert.equal(detailView(doc, { id: '1' }, 0, choices).build().intro, "Hey, I'm Maya, a junior. I build things.");

  // A later removal is made permanent from those texts.
  assert.equal(applyRemovals(doc, choices), 1);
  assert.equal(mine.intro, "Hey, I'm Maya, a junior. I build things.");
  assert.deepEqual([mine.location, mine.texts], [null, { grade: "Hey, I'm Maya. I build things." }]);
  assert.doesNotMatch(JSON.stringify(mine), /17|Toronto/);
  assert.equal(applyRemovals(doc, new Map([['42', ['age', 'grade', 'location']]])), 1);
  assert.deepEqual([mine.intro, mine.texts, mine.cuts], ["Hey, I'm Maya. I build things.", undefined, undefined]);
  assert.deepEqual(cutProblems(mine, 'Maya', false), []);
});

test('only the words that actually go are marked, even when a piece is reworded', () => {
  const intro = 'Hi! I’m Maya, and I’m based in Lisbon, originally from Porto.\n\nI finished school in 2024 — I’ve been spending my days since then painting. More.';
  const student = { id: '1', name: 'Maya', intro, cuts: {
    location: [[' and I’m based in Lisbon,', '']],
    grade: [['I finished school in 2024 — I’ve been spending my days since then painting.', 'I’ve been spending my days painting.']],
    age: [['18, in', 'In']],
  } };
  const marked = (hides = []) => marksOn(student, new Set(hides)).map((mark) => mark.kind + ':' + introWithout(student, hides).slice(mark.from, mark.to));
  assert.deepEqual(marked(), ['location:and I’m based in Lisbon', 'grade:I finished school in 2024 —', 'grade:since then']);
  assert.deepEqual(marked(['location']), ['grade:I finished school in 2024 —', 'grade:since then']);
  // The intro itself reads right once they are gone: nothing is cut on the underline alone.
  assert.equal(introWithout(student, ['grade', 'location']), 'Hi! I’m Maya, originally from Porto.\n\nI’ve been spending my days painting. More.');
});

test('a school year given as a field is shown, removable and deleted like the others', () => {
  const doc = { students: [{ id: '42', name: 'Maya', grade: '11th grade', cuts: { grade: [] }, intro: 'Hi, I am Maya.', posted: '2026-11-01' }] };
  const shown = (choices) => listView(doc, { id: '42' }, {}, choices).build().entries[0];
  assert.deepEqual([shown(new Map()).grade, shown(new Map()).canHide], ['11th grade', ['grade']]);
  const removed = new Map([['42', ['grade']]]);
  assert.deepEqual([shown(removed).grade, shown(removed).canHide], [undefined, []]);
  assert.equal(shown(null).grade, undefined);
  assert.equal(applyRemovals(doc, removed), 1);
  assert.deepEqual(doc.students[0], { id: '42', name: 'Maya', intro: 'Hi, I am Maya.', posted: '2026-11-01' });
});

test('unlabelled school years are withheld even when the prose uses different words', () => {
  const student = { id: '42', name: 'Maya', grade: '11', intro: 'I am a junior. I build tools.' };
  const doc = { students: [student] };
  const removed = new Map([['42', ['grade']]]);
  const listed = q => listView(doc, { id: '1' }, { q }, removed).build();
  assert.equal(listed('junior').matched, 0);
  assert.equal(listed('').entries[0].excerpt, '');
  assert.equal(detailView(doc, { id: '1' }, 0, removed).build().intro, '');
  const before = JSON.stringify(doc);
  assert.throws(() => applyRemovals(doc, removed), /redaction labels/);
  assert.equal(JSON.stringify(doc), before);
  student.cuts = { grade: [['I am a junior.', '']] };
  assert.equal(applyRemovals(doc, removed), 1);
  assert.deepEqual(student, { id: '42', name: 'Maya', intro: 'I build tools.' });
});

test('an entry with texts needs one for every combination that is left', () => {
  const baked = { id: '1', name: 'Maya', intro: 'Hi.', location: 'Toronto', texts: { grade: 'a', location: 'b' } };
  assert.match(problems(baked)[0], /no text for removing grade and location together/);
  assert.deepEqual(problems({ ...baked, texts: { grade: 'a', location: 'b', 'grade+location': 'c' } }), []);
  assert.match(problems({ ...baked, texts: { location: 'b' }, cuts: {} })[0], /one or the other/);
  // With the combination missing, the site shows nothing of that intro rather than the wrong text.
  assert.equal(introWithout(baked, ['grade', 'location']), '');
});

test('the record of removals is read from the database output', () => {
  const output = JSON.stringify([{ results: [
    { member_id: '42', hide: '["location","age","name"]' }, { member_id: '7', hide: 'not json' }, { member_id: '8', hide: '[]' },
  ], success: true }]);
  assert.deepEqual([...removalsFrom(output)], [['42', ['age', 'location']], ['7', ['age', 'grade', 'location']]]);
  assert.throws(() => removalsFrom(''), /Unreadable/);
  assert.equal(removalsFrom('[{"results":[],"success":true}]').size, 0);
  assert.throws(() => removalsFrom('Error: something else'));
});
