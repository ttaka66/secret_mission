import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, advance, createRoom, GUESS_MS, join, REVIEW_MS, snapshot } from '../src/game.ts';
import { missions } from '../src/missions.ts';

function setup(size = 5) {
  const member = (index: number) => ({ id: 'p' + index, name: 'Player ' + index, token: 'token' + index });
  const room = createRoom('ABC234', member(0), 0);
  for (let i = 1; i < size; i++) join(room, member(i), 0);
  const send = (id: string, type: string, data = {}, now = 0) =>
    act(room, id, { type, round: room.round, ...data }, now);
  return { room, send };
}

test('mission corpus, balanced distinct deals and natural four-choice ballots for eight players', () => {
  assert.ok(missions.length >= 100);
  assert.equal(new Set(missions.map(mission => mission.title)).size, missions.length);
  for (const count of [1, 2, 3]) {
    for (let iteration = 0; iteration < 30; iteration++) {
      const { room, send } = setup(8);
      send('p0', 'settings', { minutes: 8, count });
      send('p0', 'start');
      const all = Object.values(room.assignments).flat().map(item => item.mission);
      const used = new Set(all);
      assert.equal(used.size, 8 * count);
      for (const { id } of room.players) {
        const own = room.assignments[id].map(item => item.mission);
        assert.equal(new Set(own.map(id => missions[id].category)).size, count);
        const { correct, choices } = room.ballots[id];
        assert.ok(own.includes(correct));
        assert.equal(new Set(choices).size, 4);
        assert.ok(choices.includes(correct));
        for (const choice of choices.filter(choice => choice !== correct)) {
          assert.equal(missions[choice].category, missions[correct].category);
          assert.ok(!used.has(choice));
          used.add(choice);
        }
      }
    }
  }
});

test('host controls, lobby capacity, privacy, and deadline transitions', () => {
  const { room, send } = setup(3);
  assert.throws(() => send('p1', 'start'), /ホスト/);
  assert.throws(() => send('p0', 'settings', { minutes: 1, count: 8 }), /3〜8/);
  send('p0', 'start');
  const claimed = room.assignments.p0[0].mission;
  send('p0', 'claim', { mission: claimed, claimed: true });
  assert.throws(() => send('p1', 'claim', { mission: claimed, claimed: true }), /申告/);
  const view = snapshot(room, 'p1', 0);
  assert.ok(view.own.every(card => !card.claimed));
  assert.deepEqual(view.questions, []);
  assert.deepEqual(view.revealed, []);
  assert.ok(!JSON.stringify(view).includes('token0'));
  assert.equal(advance(room, 299_999), false);
  advance(room, 300_000);
  assert.equal(room.phase, 'GUESSING');
  const questions = snapshot(room, 'p1', 300_000).questions;
  assert.equal(questions.length, 2);
  assert.equal(questions[0].options.length, 4);
  assert.ok(!Object.hasOwn(questions[0], 'correct'));
  advance(room, 300_000 + GUESS_MS);
  assert.equal(room.phase, 'REVIEWING');
  advance(room, 300_000 + GUESS_MS + REVIEW_MS);
  assert.equal(room.phase, 'RESULTS');
  assert.equal(snapshot(room, 'p0', 0).standings[0].score, 0);
  assert.throws(() => setup(2).send('p0', 'start'), /3人以上/);
  assert.throws(() => join(setup(8).room, { id: 'nine', name: '9', token: '' }, 0), /満員/);
});

test('majority, correct guesses, stealth, immutable submissions, ties and rematch', () => {
  const { room, send } = setup();
  send('p0', 'start');
  const spotted = room.ballots.p0.correct;
  const [stealth, rejected] = room.assignments.p0.map(card => card.mission).filter(id => id !== spotted);
  for (const mission of [spotted, stealth, rejected]) send('p0', 'claim', { mission, claimed: true });
  advance(room, 300_000);
  const wrong = (target: string) => room.ballots[target].choices.find(id => id !== room.ballots[target].correct)!;
  for (const { id } of room.players) {
    const answers = Object.fromEntries(room.players.filter(player => player.id !== id).map(player => [
      player.id, id === 'p1' && player.id === 'p0' ? spotted : wrong(player.id),
    ]));
    send(id, 'guess', { answers }, 301_000);
    if (id === 'p0') assert.throws(() => send(id, 'guess', { answers }), /回答済み/);
  }
  assert.equal(room.phase, 'REVIEWING');
  assert.throws(() => send('p0', 'vote', { mission: spotted, approve: true }), /投票できません/);
  for (const [index, { id }] of room.players.slice(1).entries()) {
    for (const mission of [spotted, stealth, rejected]) {
      const approve = index < (mission === rejected ? 2 : 3);
      send(id, 'vote', { mission, approve }, 302_000);
      if (index === 0) assert.throws(() => send(id, 'vote', { mission, approve }), /投票済み/);
    }
  }
  const result = snapshot(room, 'p0', 302_000);
  assert.equal(result.phase, 'RESULTS');
  assert.deepEqual(result.standings.map(row => [row.rank, row.score]), [[1, 250], [2, 100], [3, 0], [3, 0], [3, 0]]);
  assert.deepEqual(new Set(result.standings[0].completed.map(card => card.id)), new Set([spotted, stealth]));
  assert.equal(result.guessResults.filter(result => result.correct).length, 1);
  send('p0', 'rematch');
  assert.equal(room.phase, 'LOBBY');
  assert.equal(room.players.length, 5);
  send('p0', 'start');
  assert.throws(() => send('p0', 'claim', { round: 1, mission: spotted, claimed: true }), /ラウンド/);
});
