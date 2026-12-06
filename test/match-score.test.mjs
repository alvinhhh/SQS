import assert from 'node:assert/strict';
import test from 'node:test';
import { matchScore } from '../scripts/match-score.mjs';

const first = { id: '1' };
const second = { id: '2' };
const answers = { topic: 0.5, firstWants: 0.8, secondWants: 0.2, firstHelped: 0.9, secondHelped: 0.1, ground: 0.4 };
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} differs from ${expected}`);

test('complementary expertise adds to the original directional weights', () => {
  const bonus = 0.08 * (0.9 - 0.3) / 0.7 * 0.5;
  near(matchScore(first, second, answers), 0.32 * 0.5 + 0.24 * 0.8 + 0.12 * 0.2 + 0.16 * 0.9 + 0.08 * 0.1 + 0.08 * 0.4 + bonus);
  near(matchScore(second, first, answers), 0.32 * 0.5 + 0.24 * 0.2 + 0.12 * 0.8 + 0.16 * 0.1 + 0.08 * 0.9 + 0.08 * 0.4 + bonus);
});

test('different interests alone earn no bonus and specific shared interests still count', () => {
  const general = { topic: 0, firstWants: 0, secondWants: 0, firstHelped: 0.3, secondHelped: 0, ground: 0 };
  near(matchScore(first, second, general), 0.16 * 0.3);
  near(matchScore(first, second, { ...general, topic: 1 }), 0.32 + 0.16 * 0.3);
  near(matchScore(first, second, { ...general, firstHelped: 1 }), 0.16 + 0.08);
  near(matchScore(first, second, { ...general, topic: 1, firstHelped: 1 }), 0.32 + 0.16);
});

test('only a pair of Academy Staff gets the 50% reduction, in either direction', () => {
  const staffA = { ...first, badge: 'Academy Staff' };
  const staffB = { ...second, badge: ' academy staff ' };
  near(matchScore(staffA, staffB, answers), matchScore(first, second, answers) / 2);
  near(matchScore(staffB, staffA, answers), matchScore(second, first, answers) / 2);
  near(matchScore(staffA, second, answers), matchScore(first, second, answers));
  near(matchScore(first, staffB, answers), matchScore(first, second, answers));
  const other = { badge: 'Volunteer', subjects: ['Academy Staff'] };
  near(matchScore({ ...first, ...other }, { ...second, ...other }, answers), matchScore(first, second, answers));
});
