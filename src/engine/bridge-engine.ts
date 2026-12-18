import { pendingVotes, claimOutcome } from "./same-claim.js";
import { randomInt } from "node:crypto";
import { legalFollows, trickWinner, suitOf, sortTrickCards, type TrickPlay } from "./trick-taking-core.js";
import { BIDS, bidRank, bidStrain } from "./honeymoon-rules.js";
import { highCardPoints } from "./lightbridge-rules.js";
import { sideOf, partnerOf, vulnerabilityFor, buildBridgeRules, formatBridgeRules, normalizeBridgeOptions,
  BRIDGE_LABEL, BRIDGE_RULES_VERSION, BRIDGE_OPTION_DESCRIPTIONS, scoreBridgeRound,
  type BridgeOptions, type BridgeRules, type BridgeContract, type BridgeVulnerability } from "./bridge-rules.js";
import { CHAIRS, type EngineEvent, type EngineTransition, type GameBoardView, type GameEngine, type LegalAction, type LegalPlay } from "./types.js";

export interface BridgeState {
  phase: "bidding" | "play" | "ended";
  order: string[];
  dealer: string;
  vulnerable: BridgeVulnerability;
  dummyRevealed: boolean;
  claim: { by: string; tricks: number; statement: string; votes: Record<string, "agree" | "reject"> } | null;
  exposed: string[];
  hands: Record<string, string[]>;
  bids: { seatId: string; call: string }[];
  contract: BridgeContract | null;
  trump: string | null;
  trick: { leader: string; plays: TrickPlay[] } | null;
  tricksWon: Record<string, number>;
  active: string | null;
  lastTrick: { winnerSeatId: string; plays: TrickPlay[] } | null;
  lastRoundScores: Record<string, number> | null;
  lastRoundDetail: string | null;
}
type PublicPlay = { seat_id: string; card: string };
export interface BridgeBoard extends GameBoardView {
  readonly phase: BridgeState["phase"];
  readonly dealer_seat_id: string;
  readonly contract: { declarer_seat_id: string; dummy_seat_id: string; bid: string; doubled: 0 | 1 | 2 } | null;
  readonly vulnerable: BridgeVulnerability;
  readonly claim: { by_seat_id: string; tricks: number; remaining: number; statement: string;
    votes: Record<string, "agree" | "reject">; voter_seat_ids: string[] } | null;
  readonly exposed_hands: Record<string, string[]>;
  readonly dummy_hand: string[] | null;
  readonly trump: string | null;
  readonly bids: { seat_id: string; call: string }[];
  readonly viewer_hcp: number | null;
  readonly trick: { leader_seat_id: string; plays: PublicPlay[] } | null;
  readonly tricks_won: { ns: number; ew: number };
  readonly last_trick: { winner_seat_id: string; plays: PublicPlay[] } | null;
  readonly seat_status: Record<string, "waiting" | "active">;
  readonly last_round_scores: Record<string, number> | null;
  readonly last_round_detail: string | null;
}

// 叫牌紀錄是叫牌階段的唯一來源；contract 留到叫牌結束才建立。
function highestCall(state: BridgeState): { seatId: string; bid: string; doubled: 0 | 1 | 2 } | null {
  let highest: { seatId: string; bid: string; doubled: 0 | 1 | 2 } | null = null;
  for (const { seatId, call } of state.bids) {
    if (bidRank(call) >= 0) highest = { seatId, bid: call, doubled: 0 };
    else if (highest && call === "X") highest.doubled = 1;
    else if (highest && call === "XX") highest.doubled = 2;
  }
  return highest;
}
const nextSeat = (state: BridgeState, seat: string): string => state.order[(state.order.indexOf(seat) + 1) % 4]!;
// active 是操作人；本墩順序保留實際出牌的席位（含夢家）。
function handSeat(state: BridgeState): string {
  const trick = state.trick!;
  return state.order[(state.order.indexOf(trick.leader) + trick.plays.length) % 4]!;
}
function controller(state: BridgeState, seatId: string): string {
  return seatId === partnerOf(state.order, state.contract!.declarer) ? state.contract!.declarer : seatId;
}
const teamTricks = (state: BridgeState): { ns: number; ew: number } => ({ ns: state.tricksWon[state.order[0]!]!, ew: state.tricksWon[state.order[1]!]! });
const availableBids = (state: BridgeState): readonly string[] => BIDS.slice(bidRank(highestCall(state)?.bid ?? "") + 1);
function remainingTricks(state: BridgeState): number {
  const { ns, ew } = teamTricks(state);
  return 13 - ns - ew;
}

function voters(state: BridgeState): string[] {
  const dummy = partnerOf(state.order, state.contract!.declarer);
  return state.order.filter((seat) => seat !== dummy && seat !== state.claim!.by);
}

function pendingSeatIds(state: BridgeState): string[] {
  if (state.claim) return pendingVotes(state.claim, voters(state));
  return state.phase !== "ended" && state.active ? [state.active] : [];
}

function legalPlays(state: BridgeState, seatId: string): LegalPlay[] {
  if (state.claim || state.active !== seatId || state.phase === "ended") return [];
  if (state.phase === "bidding") return availableBids(state).map((bid) => ({ action: "bid", cards: [bid], label: "可叫" }));
  const owner = handSeat(state);
  const hand = state.hands[owner]!;
  const first = state.trick!.plays[0];
  return (first ? legalFollows(hand, suitOf(first.card)) : hand).map((card) => ({ action: "play_card", cards: [card], label: owner === seatId ? "可出" : "替夢家出" }));
}
function legalActions(state: BridgeState, seatId: string, options: BridgeOptions): LegalAction[] {
  if (state.claim) return pendingSeatIds(state).includes(seatId)
    ? [{ action: "agree_claim", label: "同意" }, { action: "reject_claim", label: "不同意" }] : [];
  if (state.active !== seatId || state.phase === "ended") return [];
  if (state.phase !== "bidding") return [{ action: "play_card", label: "出牌" }, { action: "claim", label: "攤牌" }];
  const actions: LegalAction[] = availableBids(state).length ? [{ action: "bid", label: "叫牌" }] : [];
  actions.push({ action: "pass", label: "PASS" });
  const highest = highestCall(state);
  if (options.doubling && highest) {
    if (sideOf(state.order, highest.seatId) !== sideOf(state.order, seatId) && highest.doubled === 0) actions.push({ action: "double", label: "Double" });
    if (sideOf(state.order, highest.seatId) === sideOf(state.order, seatId) && highest.doubled === 1) actions.push({ action: "redouble", label: "Redouble" });
  }
  return actions;
}
function dealState(deck: readonly string[], seats: readonly string[], dealer: string, vulnerable: BridgeVulnerability): BridgeState {
  return { phase: "bidding", order: [...seats], dealer, vulnerable: { ...vulnerable }, dummyRevealed: false, claim: null, exposed: [],
    hands: Object.fromEntries(seats.map((seat, i) => [seat, sortTrickCards(deck.slice(i * 13, (i + 1) * 13))])),
    bids: [], contract: null, trump: null, trick: null, tricksWon: Object.fromEntries(seats.map((seat) => [seat, 0])),
    active: dealer, lastTrick: null, lastRoundScores: null, lastRoundDetail: null };
}
function redeal(state: BridgeState): BridgeState {
  const deck = state.order.flatMap((seat) => state.hands[seat]!);
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return dealState(deck, state.order, state.dealer, state.vulnerable);
}
export const bridgeEngine: GameEngine<BridgeState, BridgeOptions> = {
  mode: "bridge", label: BRIDGE_LABEL, rulesVersion: BRIDGE_RULES_VERSION,
  seats: { min: 4, max: 4, fixed: true, chairs: CHAIRS }, optionDescriptions: BRIDGE_OPTION_DESCRIPTIONS,
  normalizeOptions: normalizeBridgeOptions, buildRules: buildBridgeRules, formatRules: (rules) => formatBridgeRules(rules as BridgeRules),
  deal(input, options) {
    const dealer = input.seatIds[(input.round - 1) % 4]!;
    const vulnerable = vulnerabilityFor(options, input.round, (input.round - 1) % 4);
    const description = vulnerable.ns && vulnerable.ew ? "本局都有身價。" : vulnerable.ns ? "本局北南有身價。" : vulnerable.ew ? "本局東西有身價。" : "本局都無身價。";
    return { state: dealState(input.deck.map((card) => card.code), input.seatIds, dealer, vulnerable),
      events: [{ kind: "turn_started", seatId: dealer, text: `第 ${input.round} 局開始，{name} 發牌並先叫牌。` },
        { kind: "vulnerability", seatId: null, text: description }], result: null };
  },
  pendingSeatIds,
  syncKey: (state) => state.claim ? `claim:${remainingTricks(state)}:${state.claim.by}` : null,
  legalActions, legalPlays,
  apply(state, seatId, action, options) {
    if (!pendingSeatIds(state).includes(seatId)) throw new Error("現在不是你的回合。");
    if (!legalActions(state, seatId, options).some((legal) => legal.action === action.action)) throw new Error("現在不能執行這個動作。");
    if (action.action === "claim") return proposeClaim(structuredClone(state), seatId, action.cards);
    if (state.claim) {
      if (action.cards.length) throw new Error("攤牌投票不帶牌。");
      return voteClaim(structuredClone(state), seatId, action.action === "agree_claim");
    }
    if (action.action === "bid" || action.action === "play_card") {
      if (action.cards.length !== 1 || !legalPlays(state, seatId).some((play) => play.cards[0] === action.cards[0])) throw new Error("請從合法清單選一個叫品或一張牌；出牌必須跟花色。");
    } else if (action.cards.length !== 0) throw new Error("PASS／Double／Redouble 不帶牌。");
    const next = structuredClone(state);
    const events: EngineEvent[] = [];
    if (action.action === "play_card") return applyCard(next, seatId, action.cards[0]!);
    const highest = highestCall(state);
    const call = action.action === "bid" ? action.cards[0]! : action.action === "pass" ? "PASS" : action.action === "double" ? "X" : "XX";
    next.bids.push({ seatId, call });
    next.active = nextSeat(state, seatId);
    if (action.action !== "pass") {
      events.push({ kind: action.action, seatId, text: action.action === "bid" ? `{name} 叫 ${call}。` : `{name} ${action.action === "double" ? "Double" : "Redouble"}。` });
    } else if (highest && next.bids.slice(-3).length === 3 && next.bids.slice(-3).every((bid) => bid.call === "PASS")) {
      const declarer = next.bids.find((bid) => bidRank(bid.call) >= 0 && bidStrain(bid.call) === bidStrain(highest.bid)
        && sideOf(state.order, bid.seatId) === sideOf(state.order, highest.seatId))!.seatId;
      next.contract = { bid: highest.bid, doubled: highest.doubled, declarer };
      next.trump = bidStrain(highest.bid) === "NT" ? null : bidStrain(highest.bid);
      next.phase = "play";
      next.active = nextSeat(state, declarer);
      next.trick = { leader: next.active, plays: [] };
      const suffix = "X".repeat(highest.doubled);
      events.push({ kind: "pass", seatId, text: "{name} PASS。" }, { kind: "contract", seatId: declarer, text: `合約 ${highest.bid}${suffix} 由 {name} 主打。` },
        { kind: "dummy", seatId: partnerOf(state.order, declarer), text: "{name} 是夢家。" });
    } else if (!highest && next.bids.length === 4) {
      const dealt = redeal(state);
      return { state: dealt, events: [{ kind: "redeal", seatId: dealt.dealer, text: "四家都 PASS，重新發牌，仍由 {name} 發牌。" }], result: null };
    } else events.push({ kind: "pass", seatId, text: "{name} PASS。" });
    return { state: next, events, result: null };
  },
  onSeatRemoved(state, seatId) {
    return state.phase !== "ended" && state.order.includes(seatId) ? "abort" : { state, events: [], result: null };
  },
  transferSeat(state, fromSeatId, toSeatId) {
    if (!state.order.includes(fromSeatId)) return state;
    const next = structuredClone(state);
    const rekey = (seat: string): string => seat === fromSeatId ? toSeatId : seat;
    const record = <T>(value: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(value).map(([seat, data]) => [rekey(seat), data]));
    const plays = (value: TrickPlay[]): TrickPlay[] => value.map((play) => ({ ...play, seatId: rekey(play.seatId) }));
    next.exposed = next.exposed.map(rekey);
    if (next.claim) {
      next.claim.by = rekey(next.claim.by);
      next.claim.votes = record(next.claim.votes);
    }
    next.order = state.order.map(rekey);
    next.dealer = rekey(state.dealer);
    next.hands = record(next.hands); next.tricksWon = record(next.tricksWon);
    next.bids = next.bids.map((bid) => ({ ...bid, seatId: rekey(bid.seatId) }));
    if (next.contract) next.contract.declarer = rekey(next.contract.declarer);
    if (next.active !== null) next.active = rekey(next.active);
    if (next.trick) next.trick = { leader: rekey(next.trick.leader), plays: plays(next.trick.plays) };
    if (next.lastTrick) next.lastTrick = { ...next.lastTrick, winnerSeatId: rekey(next.lastTrick.winnerSeatId), plays: plays(next.lastTrick.plays) };
    if (next.lastRoundScores) next.lastRoundScores = record(next.lastRoundScores);
    return next;
  },
  isGameOver: (options, summary) => options.end_mode === "rounds" ? summary.round >= options.end_rounds : Object.values(summary.scores).some((score) => score >= options.end_score),
  view(state, viewerSeatId): BridgeBoard {
    const plays = (value: TrickPlay[]): PublicPlay[] => value.map((play) => ({ seat_id: play.seatId, card: play.card }));
    return { phase: state.phase, dealer_seat_id: state.dealer, contract: state.contract ? { declarer_seat_id: state.contract.declarer, dummy_seat_id: partnerOf(state.order, state.contract.declarer), bid: state.contract.bid, doubled: state.contract.doubled } : null,
      claim: state.claim ? { by_seat_id: state.claim.by, tricks: state.claim.tricks, remaining: remainingTricks(state),
        statement: state.claim.statement, votes: { ...state.claim.votes }, voter_seat_ids: voters(state) } : null,
      exposed_hands: Object.fromEntries(state.exposed.map((seat) => [seat, [...state.hands[seat]!]])),
      vulnerable: { ...state.vulnerable }, dummy_hand: state.dummyRevealed ? [...state.hands[partnerOf(state.order, state.contract!.declarer)]!] : null,
      trump: state.trump, bids: state.bids.map((bid) => ({ seat_id: bid.seatId, call: bid.call })),
      viewer_hcp: state.phase === "bidding" && viewerSeatId !== null && state.order.includes(viewerSeatId) ? highCardPoints(state.hands[viewerSeatId]!) : null,
      trick: state.trick ? { leader_seat_id: state.trick.leader, plays: plays(state.trick.plays) } : null, tricks_won: teamTricks(state),
      last_trick: state.lastTrick ? { winner_seat_id: state.lastTrick.winnerSeatId, plays: plays(state.lastTrick.plays) } : null,
      seat_status: Object.fromEntries(state.order.map((seat) => [seat, pendingSeatIds(state).includes(seat) ? "active" : "waiting"])),
      last_round_scores: state.lastRoundScores ? { ...state.lastRoundScores } : null, last_round_detail: state.lastRoundDetail };
  },
  hand: (state, seatId) => state.hands[seatId] ?? [],
  serialize: (state) => state,
  restore(saved) {
    const state = structuredClone(saved) as BridgeState;
    state.claim ??= null;
    state.exposed ??= [];
    return state;
  },
};

function applyCard(state: BridgeState, seatId: string, card: string): EngineTransition<BridgeState> {
  if (state.hands[partnerOf(state.order, state.contract!.declarer)]!.includes(card)) seatId = partnerOf(state.order, state.contract!.declarer);
  state.dummyRevealed = true;
  state.hands[seatId] = state.hands[seatId]!.filter((held) => held !== card);
  state.trick!.plays.push({ seatId, card });
  const events: EngineEvent[] = [{ kind: "card_played", seatId, text: `{name} 出 ${card}。` }];
  const plays = state.trick!.plays;
  if (plays.length < 4) {
    state.active = controller(state, nextSeat(state, seatId));
    return { state, events, result: null };
  }
  const winner = trickWinner(plays, suitOf(plays[0]!.card), state.trump);
  state.lastTrick = { winnerSeatId: winner, plays: [...plays] };
  state.tricksWon[winner]! += 1;
  state.tricksWon[partnerOf(state.order, winner)]! += 1;
  const count = teamTricks(state).ns + teamTricks(state).ew;
  events.push({ kind: "trick_won", seatId: winner, text: `{name} 贏得第 ${count} 墩。` });
  if (count === 13) return finishRound(state, events);
  state.trick = { leader: winner, plays: [] }; state.active = controller(state, winner);
  return { state, events, result: null };
}

function proposeClaim(state: BridgeState, by: string, cards: readonly string[]): EngineTransition<BridgeState> {
  if (cards.length !== 2) throw new Error("攤牌請填墩數與打牌路線說明。");
  const remaining = remainingTricks(state);
  const tricks = Number(cards[0]);
  if (!/^\d+$/.test(cards[0]!) || tricks > remaining) throw new Error(`墩數須為 0 到 ${remaining} 的整數。`);
  const statement = cards[1]!.trim();
  if (!statement || [...statement].length > 200) throw new Error("打牌路線說明須為 1 到 200 字。");
  state.claim = { by, tricks, statement, votes: {} };
  if (!state.exposed.includes(by)) state.exposed.push(by);
  return { state, events: [{ kind: "claim", seatId: by, text: `{name} 攤牌：剩下 ${remaining} 墩拿 ${tricks} 墩。`, literal: `說明：${statement}` }], result: null };
}

function voteClaim(state: BridgeState, seatId: string, agree: boolean): EngineTransition<BridgeState> {
  const claim = state.claim!;
  claim.votes[seatId] = agree ? "agree" : "reject";
  const events = [agree ? { kind: "claim_agreed", seatId, text: "{name} 同意攤牌。" }
    : { kind: "claim_rejected", seatId, text: "{name} 不同意攤牌，繼續打。" }];
  const outcome = claimOutcome(claim, voters(state));
  if (outcome !== null) state.claim = null;
  if (!outcome) return { state, events, result: null };

  const conceded = remainingTricks(state) - claim.tricks;
  const side = sideOf(state.order, claim.by);
  for (const seat of state.order) state.tricksWon[seat]! += sideOf(state.order, seat) === side ? claim.tricks : conceded;
  state.trick = null;
  return finishRound(state, events, "攤牌成立；");
}

function finishRound(state: BridgeState, events: EngineEvent[], prefix = ""): EngineTransition<BridgeState> {
  const scored = scoreBridgeRound(state.contract!, teamTricks(state), state.vulnerable, state.order);
  const scoringSeat = state.order.reduce((best, seat) => scored.scores[seat]! > scored.scores[best]! ? seat : best);
  state.phase = "ended"; state.active = null;
  state.lastRoundScores = scored.scores; state.lastRoundDetail = prefix + scored.detail;
  return { state, events, result: { winnerSeatId: scoringSeat, scoreDelta: scored.scores, gameOver: false, text: "本局結束，{name} 那隊得分。" } };
}
