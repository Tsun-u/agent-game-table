import type { Card } from "../cards.js";

/** 四人搭檔遊戲的椅子名，順時針；對面（隔一位）是搭檔。 */
export const CHAIRS = ["北", "東", "南", "西"] as const;

/** 席位對引擎送出的一個動作。 */
export interface SeatAction {
  readonly action: string;
  readonly cards: readonly string[];
}

export interface LegalAction {
  readonly action: string;
  readonly label: string;
}

/** 伺服器算好的一組可出牌；action 預設 play_cards，亮牌、傳牌等也走這個形狀。 */
export interface LegalPlay {
  readonly action: string;
  readonly cards: readonly string[];
  readonly label: string;
}

export interface RoundResult {
  readonly winnerSeatId: string | null;
  /** seatId → 本局分數增減；沒列的席位視為 0。 */
  readonly scoreDelta: Readonly<Record<string, number>>;
  /** 整場結束（例如拱豬有人到 -1000）；大老二永遠 false。 */
  readonly gameOver: boolean;
  /** 局結束的公告，同樣支援 {name}（贏家）與 {round}。 */
  readonly text: string;
}

/** 事件文字裡的 {name} 由牌桌層換成該席位的名字、{round} 換成局數；沒有席位時 {name} 會被拿掉。 */
export interface EngineEvent {
  /** 接在代入席位名稱與局數後的文字末尾，保留玩家輸入的原文。 */
  readonly literal?: string;
  readonly kind: string;
  readonly seatId: string | null;
  readonly text: string;
}

export interface EngineTransition<State> {
  readonly state: State;
  readonly events: readonly EngineEvent[];
  readonly result: RoundResult | null;
}

/** 開桌表單的一個規則選項；布林是開關，數字可自填，choice 是下拉。 */
/** 只在另一個選項等於某值時才顯示（例如結束分數只在分數制出現）；引擎的 normalizeOptions 仍照常收值。 */
export interface OptionVisibility {
  readonly key: string;
  readonly value: boolean | number | string;
}

export type OptionDescription =
  | { readonly key: string; readonly type: "boolean"; readonly label: string; readonly description: string; readonly default: boolean; readonly visibleWhen?: OptionVisibility }
  | { readonly key: string; readonly type: "number"; readonly label: string; readonly description: string; readonly default: number; readonly min?: number; readonly max?: number; readonly visibleWhen?: OptionVisibility }
  | { readonly key: string; readonly type: "choice"; readonly label: string; readonly description: string; readonly default: string; readonly choices: readonly { readonly value: string; readonly label: string }[]; readonly visibleWhen?: OptionVisibility };

export interface GameSummary {
  readonly round: number;
  /** 入座席位的累積分；累積分在牌桌層、跟人走，引擎不持有。 */
  readonly scores: Readonly<Record<string, number>>;
}

/** 各引擎的規則物件只保證這兩個欄位，其餘欄位由引擎自訂。 */
export interface GameRules {
  readonly rules_version: string;
  readonly game: string;
}

/** 引擎回給視圖的桌面；每款遊戲形狀不同，牌桌層只負責轉交。 */
export interface GameBoardView {
  readonly phase: string;
  readonly [key: string]: unknown;
}

export interface DealInput {
  /** 上一局由引擎保留、帶入新局的資料。 */
  readonly carry?: unknown;
  readonly deck: readonly Card[];
  readonly seatIds: readonly string[];
  readonly round: number;
}

/**
 * 遊戲引擎：從發牌到結算的一切都在這裡，狀態是可序列化的普通物件。
 * 牌桌層負責成員、席位、憑證、版本、冪等、等待喚醒、事件信封、聊天與持久化。
 */
export interface GameEngine<State = unknown, Options = unknown> {
  readonly mode: string;
  readonly label: string;
  readonly rulesVersion: string;
  /** chairs 有值代表位置有意義（對面是搭檔），長度等於 max，入座時可挑椅子；沒有就照入座順序排。 */
  readonly seats: { readonly min: number; readonly max: number; readonly fixed: boolean; readonly chairs?: readonly string[] };
  readonly optionDescriptions: readonly OptionDescription[];
  normalizeOptions(value: unknown): Options;
  buildRules(options: Options): GameRules;
  formatRules(rules: GameRules): string;

  deal(input: DealInput, options: Options): EngineTransition<State>;
  /** 現在可以行動的席位；大老二永遠 0 或 1 個，傳牌、叫牌類階段可以多個。 */
  pendingSeatIds(state: State): readonly string[];
  legalActions(state: State, seatId: string, options: Options): readonly LegalAction[];
  legalPlays(state: State, seatId: string, options: Options): readonly LegalPlay[];
  apply(state: State, seatId: string, action: SeatAction, options: Options): EngineTransition<State>;
  /** 觀眾送出的動作，成員名字取送出當下的顯示名稱。 */
  audienceAction?(state: State, member: { id: string; name: string }, action: SeatAction, options: Options): EngineTransition<State>;
  /** 取出需要跨局保留的資料。 */
  carryOver?(state: State): unknown;
  /** 同時行動階段的決策點識別；值不變時，其他人送出動作不影響你的決策，牌桌層據此放寬版本檢查。輪流行動的階段回傳 null 或不實作。 */
  syncKey?(state: State): string | null;
  /** 回傳目前階段的計時識別與秒數，不計時則回傳 null。 */
  turnTimer?(state: State, options: Options): { key: string; seconds: number } | null;
  /** 計時到期時推進目前階段。 */
  onTimeout?(state: State, options: Options): EngineTransition<State>;
  /** 局中有人離桌：回傳接續後的狀態，或 "abort" 表示本局流局。 */
  onSeatRemoved(state: State, seatId: string, options: Options): EngineTransition<State> | "abort";
  /** 代打：把 fromSeatId 在局內的一切（手牌、輪到誰、已出的牌）改掛到 toSeatId 名下。 */
  transferSeat(state: State, fromSeatId: string, toSeatId: string): State;
  /** 一局結算後，依累積分與局數判斷整場是否結束（例如拱豬 -1000 或打滿 N 局）；大老二永遠 false。 */
  isGameOver(options: Options, summary: GameSummary): boolean;
  view(state: State, viewerSeatId: string | null, options: Options): GameBoardView;
  hand(state: State, seatId: string): readonly string[];
  serialize(state: State): unknown;
  restore(saved: unknown): State;
}
