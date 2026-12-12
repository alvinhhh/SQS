// The CLI and the Discord save job share the same ordering, inputs, rubric and score scale.
import { matchProfile } from './scripts/match-score.mjs';

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-latest';
export const RUBRIC = 2;       // bump when the questions below change, so every pair is scored again

// Six questions per pair, one thing each, because Jev judges one dimension at a time.
// Each level describes a situation and carries the worth we give it (0 to 1). Jev returns how
// likely each level is; a pair's value on a question is the worth of its levels weighted by that.
//
// Two of the questions are asked in both directions, because wanting to meet someone is not
// symmetric: A may be exactly who B is looking for while B is not who A asked for.
const level = (worth, text) => ({ worth, text });
const wants = (who, other) => ({
  instructions: `Whether the ${other} person is someone the ${who} person says they want to meet, hear from or work with.`,
  levels: [
    level(0, `The ${who} person does not say what kind of people, topics or help they are looking for.`),
    level(0, `The ${who} person says who or what they want to hear about, and the ${other} person does not fit it.`),
    level(0.5, `The ${other} person loosely fits what the ${who} person says they want to hear about.`),
    level(1, `The ${other} person clearly fits: they do or care about exactly what the ${who} person asks to hear from people about.`),
  ],
});
const helps = (who, other) => ({
  instructions: `Whether the ${other} person could help with what the ${who} person is trying to build, research or learn.`,
  levels: [
    level(0, `Nothing the ${other} person does relates to what the ${who} person is trying to do.`),
    level(0.3, `The ${other} person has general experience that touches what the ${who} person is trying to do.`),
    level(0.75, `The ${other} person has direct experience or skills in the specific thing the ${who} person is building, researching or trying to learn.`),
    level(1, `The ${other} person offers, in their own words, the kind of help, feedback or collaboration the ${who} person asks for.`),
  ],
});
const QUESTIONS = {
  // How specific the overlap is. A shared interest in AI or startups says almost nothing in a
  // group where most people have it, so it sits near the bottom on purpose.
  topic: {
    instructions: 'How specific the overlap is between what the first person and the second person work on or care about.',
    levels: [
      level(0, 'Nothing they mention overlaps.'),
      level(0.1, 'They only share something very common among young builders, such as an interest in AI, startups, coding or building things in general.'),
      level(0.4, 'They work in the same broad field, such as both in robotics or both in biology, but on unrelated problems.'),
      level(0.75, 'They work on related problems in the same field, so each would understand the details of the other\'s work.'),
      level(1, 'They are working on, or absorbed by, the same narrow topic, technique or kind of product.'),
    ],
  },
  firstWants: wants('first', 'second'),
  secondWants: wants('second', 'first'),
  firstHelped: helps('first', 'second'),
  secondHelped: helps('second', 'first'),
  // Something outside their projects that would make talking easy.
  ground: {
    instructions: 'Whether they share a pastime outside their projects, such as a sport, an instrument, a game or a hobby.',
    levels: [
      level(0, 'They mention no pastime or personal interest in common.'),
      level(0.4, 'They mention loosely similar pastimes, such as both playing some sport or both liking music.'),
      level(1, 'They mention the same specific pastime, such as the same sport, the same instrument or the same game.'),
    ],
  },
};

const questions = Object.fromEntries(Object.entries(QUESTIONS).map(([name, q]) => [
  name, { type: 'score', instructions: q.instructions, criteria: q.levels.map((l) => l.text) },
]));

export const dimensions = Object.keys(QUESTIONS);

export function jevBody(a, b, model = JEV_MODEL) {
  return JSON.stringify({ model, state: { first: matchProfile(a), second: matchProfile(b) }, questions });
}

export function jevAnswers(reply) {
  const answers = reply.answers || {};
  const values = {};
  for (const [name, q] of Object.entries(QUESTIONS)) {
    const answer = answers[name];
    if (!Number.isFinite(answer?.score)) throw new Error(`Jev's answer has nothing for "${name}".`);
    const likely = answer.probabilities;
    let value;
    if (likely && Object.keys(likely).length) {
      if (Object.entries(likely).some(([i, value]) => !q.levels[Number(i)] ||
          !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1)) {
        throw new Error('Jev returned invalid probabilities.');
      }
      // The worth of each level, weighted by how likely Jev thinks that level is.
      value = q.levels.reduce((sum, l, i) => sum + l.worth * (Number(likely[i]) || 0), 0);
    } else {
      // No breakdown: read the worth off the returned position on the scale.
      const at = Math.min(q.levels.length - 1, Math.max(0, answer.score));
      const low = Math.floor(at), high = Math.ceil(at);
      value = q.levels[low].worth + (q.levels[high].worth - q.levels[low].worth) * (at - low);
    }
    values[name] = Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  }
  return values;
}

// Judge the catalog's existing subject labels independently. A member can
// have several subjects, or no strong evidence for any of them.
export function subjectBody(intro, names) {
  return JSON.stringify({ model: JEV_MODEL, state: { intro }, questions: Object.fromEntries(names.map((name, i) => [
    's' + i, { type: 'noul', instructions: 'Is ' + name + ' a main subject of this person’s own projects, studies or sustained interests?',
      criteria: { true: 'Specific work, study or clear personal interest in the subject.',
        false: 'Absent, mentioned in passing, or only a skill the person wants from someone else.' } },
  ])) });
}

export function subjectAnswers(reply, names) {
  const scores = names.map((name, i) => {
    const value = reply?.answers?.['s' + i]?.noul;
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Invalid subject rating.');
    return { name, value };
  });
  return scores.filter(item => item.value >= 0.75).sort((a, b) => b.value - a.value).map(item => item.name);
}
