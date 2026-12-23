import { randomInt } from 'node:crypto';
import { missions } from './missions.ts';

export type Phase = 'LOBBY' | 'PLAYING' | 'GUESSING' | 'REVIEWING' | 'RESULTS';
type Player = { id: string; name: string; token: string };
type Assignment = { mission: number; claimed: boolean };
type Ballot = { correct: number; choices: number[] };

export type Room = {
  code: string;
  host: string;
  players: Player[];
  phase: Phase;
  round: number;
  minutes: number;
  count: number;
  deadline: number | null;
  updated: number;
  assignments: Record<string, Assignment[]>;
  ballots: Record<string, Ballot>;
  guesses: Record<string, Record<string, number>>;
  votes: Record<string, Record<number, boolean>>;
};

export const GUESS_MS = 60_000;
export const REVIEW_MS = 90_000;

export function createRoom(code: string, host: Player, now: number): Room {
  return {
    code, host: host.id, players: [host], phase: 'LOBBY', round: 0,
    minutes: 5, count: 3, deadline: null, updated: now,
    assignments: {}, ballots: {}, guesses: {}, votes: {},
  };
}

export class GameError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function shuffle<T>(values: T[]): T[] {
  const shuffled = [...values];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function start(room: Room, now: number) {
  const ids = missions.map((_, id) => id);
  const categories = [...new Set(missions.map(({ category }) => category))];
  const decks = Object.fromEntries(categories.map(category => [
    category, shuffle(ids.filter(id => missions[id].category === category)),
  ]));
  const order = shuffle(categories);
  room.assignments = {};
  room.ballots = {};
  room.guesses = {};
  room.votes = {};
  for (const [index, player] of room.players.entries()) {
    const assigned = Array.from({ length: room.count }, (_, offset) => ({
      mission: decks[order[(index + offset) % order.length]].pop()!,
      claimed: false,
    }));
    room.assignments[player.id] = shuffle(assigned);
  }
  for (const player of room.players) {
    const assigned = room.assignments[player.id];
    const correct = assigned[randomInt(assigned.length)].mission;
    const deck = decks[missions[correct].category];
    const decoys = deck.splice(-3, 3);
    room.ballots[player.id] = { correct, choices: shuffle([correct, ...decoys]) };
  }
  room.round++;
  room.phase = 'PLAYING';
  room.deadline = now + room.minutes * 60_000;
}

function claims(room: Room) {
  return room.players.flatMap(({ id }) => room.assignments[id]
    .filter(({ claimed }) => claimed)
    .map(({ mission }) => ({ owner: id, mission })));
}

function review(room: Room, now: number) {
  const hasClaims = claims(room).length > 0;
  room.phase = hasClaims ? 'REVIEWING' : 'RESULTS';
  room.deadline = hasClaims ? now + REVIEW_MS : null;
}

export function advance(room: Room, now: number): boolean {
  let changed = false;
  while (room.deadline !== null && now >= room.deadline) {
    const deadline = room.deadline;
    switch (room.phase) {
      case 'PLAYING':
        room.phase = 'GUESSING';
        room.deadline = deadline + GUESS_MS;
        break;
      case 'GUESSING':
        review(room, deadline);
        break;
      default:
        room.phase = 'RESULTS';
        room.deadline = null;
    }
    changed = true;
  }
  if (changed) room.updated = now;
  return changed;
}

function requirePhase(room: Room, phase: Phase) {
  if (room.phase !== phase) throw new GameError('ゲームの進行が変わりました。', 409);
}

export function join(room: Room, player: Player, now: number) {
  requirePhase(room, 'LOBBY');
  if (room.players.length >= 8) throw new GameError('ルームは満員です。', 409);
  if (room.players.some(other => other.name === player.name)) {
    throw new GameError('別のニックネームを入力してください。');
  }
  room.players.push(player);
  room.updated = now;
}

export function act(room: Room, id: string, action: Record<string, unknown>, now: number) {
  if (!room.players.some(player => player.id === id)) throw new GameError('参加情報がありません。', 401);
  if (action.round !== room.round) throw new GameError('ラウンドが変わりました。', 409);
  if (['settings', 'start', 'rematch'].includes(String(action.type)) && id !== room.host) {
    throw new GameError('この操作はホスト専用です。', 403);
  }

  switch (action.type) {
    case 'settings': {
      requirePhase(room, 'LOBBY');
      const { minutes, count } = action;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 3 || minutes > 8 ||
          typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 3) {
        throw new GameError('会話時間は3〜8分、ミッション数は1〜3件です。');
      }
      room.minutes = minutes;
      room.count = count;
      break;
    }
    case 'start':
      requirePhase(room, 'LOBBY');
      if (room.players.length < 3) throw new GameError('開始には3人以上必要です。');
      start(room, now);
      break;
    case 'claim': {
      requirePhase(room, 'PLAYING');
      const assignment = room.assignments[id].find(({ mission }) => mission === action.mission);
      if (!assignment || typeof action.claimed !== 'boolean') throw new GameError('このミッションは申告できません。');
      assignment.claimed = action.claimed;
      break;
    }
    case 'guess': {
      requirePhase(room, 'GUESSING');
      if (room.guesses[id]) throw new GameError('回答済みです。', 409);
      if (!action.answers || typeof action.answers !== 'object' || Array.isArray(action.answers)) {
        throw new GameError('全員分の回答を選んでください。');
      }
      const answers = action.answers as Record<string, number>;
      const targets = room.players.filter(player => player.id !== id);
      if (Object.keys(answers).length !== targets.length ||
          !targets.every(target => room.ballots[target.id].choices.includes(answers[target.id]))) {
        throw new GameError('全員分の回答を選んでください。');
      }
      room.guesses[id] = Object.fromEntries(targets.map(target => [target.id, answers[target.id]]));
      if (Object.keys(room.guesses).length === room.players.length) review(room, now);
      break;
    }
    case 'vote': {
      requirePhase(room, 'REVIEWING');
      const claim = claims(room).find(({ mission, owner }) => mission === action.mission && owner !== id);
      if (!claim || typeof action.approve !== 'boolean') throw new GameError('この申告には投票できません。');
      const votes = room.votes[id] ??= {};
      if (Object.hasOwn(votes, claim.mission)) throw new GameError('投票済みです。', 409);
      votes[claim.mission] = action.approve;
      if (claims(room).every(({ mission, owner }) => room.players.every(player =>
        player.id === owner || Object.hasOwn(room.votes[player.id] ?? {}, mission)))) {
        room.phase = 'RESULTS';
        room.deadline = null;
      }
      break;
    }
    case 'rematch':
      requirePhase(room, 'RESULTS');
      room.phase = 'LOBBY';
      room.assignments = {};
      room.ballots = {};
      room.votes = {};
      room.guesses = {};
      room.round++;
      break;
    default:
      throw new GameError('操作が見つかりません。');
  }
  room.updated = now;
}

function card(id: number) {
  return { id, ...missions[id] };
}

function correctGuesses(room: Room) {
  return room.players.flatMap(guesser => Object.entries(room.guesses[guesser.id] ?? {})
    .filter(([target, mission]) => room.ballots[target].correct === mission)
    .map(([target, mission]) => ({ guesser: guesser.id, target, mission })));
}

export function results(room: Room) {
  const correct = correctGuesses(room);
  const standings = room.players.map(player => {
    const completed = room.assignments[player.id].filter(({ mission, claimed }) =>
      claimed && room.players.filter(voter => voter.id !== player.id && room.votes[voter.id]?.[mission] === true).length
        > (room.players.length - 1) / 2);
    const stealth = completed.filter(({ mission }) => !correct.some(guess => guess.mission === mission)).length * 50;
    const achievement = completed.length * 100;
    const deduction = correct.filter(({ guesser }) => guesser === player.id).length * 100;
    return { id: player.id, achievement, stealth, deduction, score: achievement + stealth + deduction,
      completed: completed.map(({ mission }) => card(mission)) };
  }).sort((a, b) => b.score - a.score);
  return standings.map(row => ({ ...row, rank: 1 + standings.filter(other => other.score > row.score).length }));
}

export function snapshot(room: Room, id: string, now: number) {
  const revealed = room.phase === 'REVIEWING' || room.phase === 'RESULTS';
  return {
    code: room.code, phase: room.phase, round: room.round, host: room.host, you: id,
    now, deadline: room.deadline, minutes: room.minutes, count: room.count,
    players: room.players.map(({ id, name }) => ({ id, name })),
    own: room.phase === 'PLAYING' ? room.assignments[id].map(({ mission, claimed }) => ({ ...card(mission), claimed })) : [],
    questions: room.phase === 'GUESSING' ? room.players.filter(other => other.id !== id).map(other => ({
      player: other.id, options: room.ballots[other.id].choices.map(card),
      selected: room.guesses[id]?.[other.id] ?? null,
    })) : [],
    answered: room.phase === 'GUESSING' ? Object.keys(room.guesses) : [],
    revealed: revealed ? room.players.map(player => ({
      player: player.id,
      cards: room.assignments[player.id].map(({ mission, claimed }) => ({
        ...card(mission), claimed, wasQuestion: room.ballots[player.id].correct === mission, vote: room.votes[id]?.[mission] ?? null,
      })),
    })) : [],
    guessResults: revealed ? room.players.flatMap(guesser => Object.entries(room.guesses[guesser.id] ?? {}).map(
      ([target, mission]) => ({ guesser: guesser.id, target, ...card(mission), correct: room.ballots[target].correct === mission }),
    )) : [],
    standings: room.phase === 'RESULTS' ? results(room) : [],
  };
}

export function spectatorSnapshot(room: Room, now: number) {
  return {
    code: room.code, phase: room.phase, round: room.round, now, deadline: room.deadline,
    minutes: room.minutes, count: room.count,
    players: room.players.map(({ name }) => name),
    standings: room.phase === 'RESULTS' ? results(room).map(({ id, rank, score }) => ({
      name: room.players.find(player => player.id === id)!.name, rank, score,
    })) : [],
  };
}
