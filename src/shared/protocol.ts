// Wire protocol between the host (authoritative) and guests.
//
// Guest -> host: only INTENTIONS.
//   {t:'hello', v, pid, name, color, animal}
//   {t:'ping', c, rtt}                      c = client clock, rtt = last measured round trip
//   {t:'pos', x, y}                         ~10 per second while moving
//   {t:'act', id, k, ...}                   id is unique per action; duplicates are ignored
// Host -> guest:
//   {t:'welcome', slot, code} | {t:'reject', reason, text}
//   {t:'snap', now, core, players, stations}      full state: on join and every 5 s
//   {t:'part', now, core?, players?, st?: {i, d}}  the part that changed, sent immediately
//   {t:'pos', p: [[slot, x, y], ...]}             10 per second
//   {t:'ev', k, ...}                              feed lines, emotes, alarms, personal results
//   {t:'ack', id, ok, err?} | {t:'pong', c, h} | {t:'bye', reason}
//
// Hidden information (dealer hole card, mine positions, crash point, tower
// traps, the pre-picked duck winner) only ever exists inside the host engine
// until the moment it is revealed.

import type { GameId, ItemId } from '../config';

export const PROTOCOL_VERSION = 1;

export type Phase = 'lobby' | 'briefing' | 'casino' | 'closing' | 'payment' | 'shop' | 'vote' | 'flip' | 'end';
export type Ending = 'escaped' | 'legendary' | 'ruined';

export interface PubItem { id: ItemId; armed: boolean }
export interface PubPlayer {
  slot: number;
  name: string;
  color: number;
  animal: number;
  host: boolean;
  ready: boolean;
  conn: boolean;
  ping: number;
  items: PubItem[];
  st: number; // station index or -1
}

export interface Extreme { name: string; amount: number; game: GameId }
export interface EndPlayer {
  name: string; color: number; animal: number;
  wagered: number; returned: number; net: number; bets: number; title: string;
}
export interface EndSummary {
  ending: Ending;
  bank: number;
  day: number;
  biggestWin: Extreme | null;
  worstBet: Extreme | null;
  favorite: GameId | null;
  players: EndPlayer[];
}

export interface Core {
  code: string;
  phase: Phase;
  day: number;
  floor: number;
  bank: number;
  quota: number;
  nextExtra: number; // loan surcharge added to tomorrow's quota
  tickets: number;
  stakes: number;
  phaseEnd: number;
  freezeUntil: number;
  coffee: boolean;
  bribe: boolean;
  games: GameId[];
  minBet: number;
  maxBet: number;
  loan: 'no' | 'offer' | 'used';
  shop: (ItemId | null)[];
  shopReady: number[];
  paid: { quota: number; ok: boolean; bank: number } | null;
  votes: Record<number, 'leave' | 'flip'>;
  flip: { win: boolean } | null;
  end: EndSummary | null;
  hostHidden: boolean;
  resume: { day: number; bank: number } | null;
  won: GameId[]; // games already won today (first-win Ticket taken)
}

export interface Snapshot { core: Core; players: PubPlayer[]; stations: any[] }

export interface SavedRun {
  v: number;
  savedAt: number;
  day: number; // next day to play
  bank: number;
  tickets: number;
  loanUsed: boolean;
  nextExtra: number;
  games: GameId[];
  team: any;
  players: Record<string, { name: string; items: PubItem[]; stats: any }>;
}

// ---------------------------------------------------------------- map (shared by host validation and client drawing)
export const STATION_POS: { x: number; y: number }[] = [
  { x: 280, y: 220 }, { x: 800, y: 190 }, { x: 1320, y: 220 },
  { x: 280, y: 780 }, { x: 800, y: 810 }, { x: 1320, y: 780 },
];
export const SHOP_POS = { x: 1470, y: 500 };
export const BOARD_POS = { x: 800, y: 500 };
export const SPAWN_POS = { x: 800, y: 640 };

export function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
export function cleanName(x: unknown): string | null {
  if (typeof x !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = x.replace(/[\u0000-\u001f\u007f<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  return s.length >= 1 ? s : null;
}
export function isInt(x: unknown, lo: number, hi: number): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi;
}
