// Checks the labels that let a member remove their age, school year or location from the text
// of their intro.
//
// "cuts" labels the words of an intro that state each of those:
//   { age: [[words, replacement], ...], grade: [...], location: [...], "age+location": [...] }
// Each piece of words must be in the intro exactly once. A key that joins kinds with "+" is the
// wording used when all of them are removed together, for where the separate pieces overlap or
// would not read right side by side.
//
// "texts" takes the place of "cuts" once something has been removed for good (see removals.mjs):
// the intro as it reads with each remaining combination of kinds removed as well.
import { HIDEABLE, keyOf, piecesToCut } from '../public-view.js';

// Every non-empty combination of the given kinds, as lists.
export function combinations(kinds) {
  const all = [];
  for (let mask = 1; mask < 1 << kinds.length; mask++) all.push(kinds.filter((_, i) => mask & (1 << i)));
  return all;
}

const kindsIn = (key) => key.split('+');
const isKey = (key) => {
  const kinds = kindsIn(key);
  return kinds.length > 0 && kinds.every((kind) => HIDEABLE.includes(kind)) && keyOf(new Set(kinds)) === key;
};

// Used by both the Worker and the importer. The Worker must also handle
// legacy entries where a whole field has no labels.
export function labelProblems(student, who) {
  const problems = [];
  const intro = typeof student.intro === 'string' ? student.intro : '';
  const { cuts, texts } = student;
  if (cuts != null && texts != null) problems.push(`${who}: has both "cuts" and "texts"; an entry has one or the other`);

  if (cuts != null && (typeof cuts !== 'object' || Array.isArray(cuts))) {
    problems.push(`${who}: "cuts" must be an object keyed by age, grade, location or a combination such as "age+location"`);
  } else if (cuts) {
    const spans = {};
    let sound = true;
    for (const key of Object.keys(cuts)) {
      if (!isKey(key)) {
        problems.push(`${who}: "cuts.${key}" is not age, grade, location or a combination of them written in that order`);
        sound = false;
        continue;
      }
      const list = cuts[key];
      if (!Array.isArray(list) || list.some((pair) => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[0] || typeof pair[1] !== 'string')) {
        problems.push(`${who}: "cuts.${key}" must be a list of [words, replacement] pairs`);
        sound = false;
        continue;
      }
      spans[key] = [];
      for (const [words] of list) {
        const at = intro.indexOf(words);
        if (at === -1) problems.push(`${who}: "cuts.${key}" names words that are not in the intro: ${JSON.stringify(words)}`);
        else if (intro.indexOf(words, at + 1) !== -1) problems.push(`${who}: "cuts.${key}" words appear more than once in the intro, so label a longer piece: ${JSON.stringify(words)}`);
        else spans[key].push({ from: at, to: at + words.length, words });
      }
      if (spans[key].some((a, i) => spans[key].some((b, j) => i < j && a.from < b.to && b.from < a.to))) {
        problems.push(`${who}: two pieces in "cuts.${key}" overlap`);
      }
    }
    // Whatever combination someone removes, none of the words of a removed kind may be left
    // standing. A piece is dealt with if it is placed itself, or lies inside a wider piece that is.
    if (sound && !problems.length) {
      const kinds = HIDEABLE.filter(kind => Object.keys(spans).some(key => kindsIn(key).includes(kind)));
      for (const together of combinations(kinds)) {
        if (together.length < 2) continue;
        const placed = piecesToCut(intro, cuts, new Set(together));
        for (const kind of together) {
          for (const piece of spans[kind] || []) {
            if (placed.some((other) => other.from <= piece.from && other.to >= piece.to)) continue;
            problems.push(`${who}: removing ${together.join(' and ')} together would leave ${JSON.stringify(piece.words)} (${kind}) in place; add a "cuts.${together.join('+')}" piece that covers it`);
          }
        }
      }
    }
  }

  if (texts != null && (typeof texts !== 'object' || Array.isArray(texts))) {
    problems.push(`${who}: "texts" must be an object of intro texts keyed like "cuts"`);
  } else if (texts) {
    for (const [key, text] of Object.entries(texts)) {
      if (!isKey(key) || typeof text !== 'string') problems.push(`${who}: "texts.${key}" must be the intro as text, keyed by age, grade, location or a combination`);
    }
    const kinds = HIDEABLE.filter((kind) => typeof texts[kind] === 'string');
    for (const together of combinations(kinds)) {
      if (typeof texts[together.join('+')] !== 'string') problems.push(`${who}: "texts" has no text for removing ${together.join(' and ')} together`);
    }
  }

  return problems;
}

export function cutProblems(student, who, isDemo) {
  const problems = labelProblems(student, who);
  const { cuts, texts } = student;
  // Real entries are labelled before they go in: anyone with an age or a location under their
  // name must have the words that state it marked (or an empty list, if no words do).
  if (!isDemo) {
    for (const kind of ['age', 'location']) {
      const has = kind === 'age' ? student.age != null : Boolean(student.location);
      const labelled = (cuts && Array.isArray(cuts[kind])) || (texts && typeof texts[kind] === 'string');
      if (has && !labelled) {
        problems.push(`${who}: has ${kind === 'age' ? 'an age' : 'a location'} but no "cuts.${kind}" saying which words of the intro state it (use [] if none do)`);
      }
    }
  }
  return problems;
}
