// ALL balance numbers live in this file. Nothing else hard-codes a payout,
// a timer, a price or a quota. Tune here, then run `npm test` and
// `npm run balance`.

export type GameId =
  | 'blackjack' | 'roulette' | 'slots' | 'crash' | 'plinko' | 'duck'
  | 'baccarat' | 'keno' | 'mines' | 'tower' | 'wheel' | 'hilo';

export type ItemId =
  | 'insurance' | 'sock' | 'allin' | 'brake' | 'coffee' | 'second'
  | 'crystal' | 'detector' | 'bribe' | 'megaphone';

export const GAME_IDS: GameId[] = [
  'blackjack', 'roulette', 'slots', 'crash', 'plinko', 'duck',
  'baccarat', 'keno', 'mines', 'tower', 'wheel', 'hilo',
];

export const GAME_INFO: Record<GameId, { name: string; shared: boolean; icon: string }> = {
  blackjack: { name: 'Blackjack', shared: true, icon: '🂡' },
  roulette: { name: 'Roulette', shared: true, icon: '◉' },
  slots: { name: 'Slots', shared: false, icon: '🍒' },
  crash: { name: 'Crash', shared: true, icon: '🚀' },
  plinko: { name: 'Plinko', shared: false, icon: '⏬' },
  duck: { name: 'Duck Race', shared: true, icon: '🦆' },
  baccarat: { name: 'Baccarat', shared: true, icon: '🎴' },
  keno: { name: 'Keno', shared: true, icon: '🔢' },
  mines: { name: 'Mines', shared: false, icon: '💣' },
  tower: { name: 'Cursed Tower', shared: false, icon: '🗼' },
  wheel: { name: 'Money Wheel', shared: true, icon: '🎡' },
  hilo: { name: 'Higher or Lower', shared: false, icon: '⇅' },
};

export const ITEM_INFO: Record<ItemId, { name: string; cost: number; icon: string; desc: string; kind: 'armed' | 'instant' }> = {
  insurance: { name: 'Insurance', cost: 3, icon: '🛡️', kind: 'armed', desc: 'Refunds 50% of your next loss.' },
  sock: { name: 'Lucky Sock', cost: 4, icon: '🧦', kind: 'armed', desc: 'Adds 25% to the profit of your next win.' },
  allin: { name: 'All In', cost: 3, icon: '♾️', kind: 'armed', desc: 'Removes the maximum on your next bet.' },
  brake: { name: 'Brake', cost: 3, icon: '🛑', kind: 'instant', desc: 'Freezes all new bets for 15 seconds.' },
  coffee: { name: 'Coffee', cost: 4, icon: '☕', kind: 'instant', desc: 'Adds 30 seconds to the day. Once per day.' },
  second: { name: 'Second Chance', cost: 6, icon: '🔁', kind: 'armed', desc: 'Refunds your next lost stake, up to 10% of the quota.' },
  crystal: { name: 'Crystal Ball', cost: 5, icon: '🔮', kind: 'instant', desc: 'Eliminates one losing duck before a race. Use at Duck Race.' },
  detector: { name: 'Mine Detector', cost: 4, icon: '📡', kind: 'instant', desc: 'Reveals one mine in your current Mines game.' },
  bribe: { name: 'Bribe', cost: 7, icon: '💼', kind: 'instant', desc: "Reduces today's quota by 15%. Once per day." },
  megaphone: { name: 'Megaphone', cost: 1, icon: '📣', kind: 'instant', desc: "Forces a silly message onto everyone's screen." },
};
export const ITEM_IDS = Object.keys(ITEM_INFO) as ItemId[];

export const CFG = {
  maxPlayers: 8,
  startBank: 1000,
  floors: 4,
  daysPerFloor: 3,
  gamesPerFloor: 6,

  /** Quotas from the design brief, kept for reference and for the balance report. */
  initialQuotas: [300, 500, 800, 1200, 1800, 2700, 4000, 6000, 9000, 13000, 19000, 28000],
  /** Tuned quotas actually used by the game (see BALANCE.md). */
  quotas: [10, 15, 20, 30, 45, 65, 100, 145, 210, 300, 430, 620],

  minBet: [10, 25, 100, 250],
  maxBetFraction: 0.5,

  /** Phase lengths in seconds. */
  time: {
    briefing: 10,
    casino: 300,
    closing: 20,
    payment: 7,
    shop: 45,
    vote: 30,
    flip: 6,
    betWindow: 10,
    resultHold: 4,
    soloTimeout: 20,
  },

  loan: { fraction: 0.5, interest: 0.2 },

  tickets: { perDay: 3, firstWin: 1 },
  shop: { slots: 4, maxCarry: 2 },
  item: {
    insuranceRefund: 0.5,
    sockBonus: 0.25,
    brakeSeconds: 15,
    coffeeSeconds: 30,
    secondCapOfQuota: 0.1,
    bribeCut: 0.15,
  },

  net: {
    posHz: 10,
    snapshotMs: 5000,
    rejoinMs: 60_000,
    pingMs: 2000,
    tickMs: 100,
  },

  map: { w: 1600, h: 1000, speed: 300, reach: 120 },

  blackjack: { decks: 6, seats: 8, decisionSeconds: 12, win: 2, natural: 2.5, push: 1, dealerHold: 5 },
  roulette: { straight: 36, even: 2, dozen: 3, spinSeconds: 5, maxChips: 24 },
  slots: {
    spinSeconds: 2,
    symbols: ['cherry', 'lemon', 'bell', 'star', 'seven', 'skull'] as const,
    weights: [7, 5, 4, 2, 1, 1],
    three: [5, 10, 15, 60, 400, 0],
    twoCherries: 1.5,
  },
  crash: { houseFactor: 0.97, cap: 50, growth: 0.12, minAuto: 1.01 },
  plinko: {
    rows: 12,
    maxBalls: 5,
    dropSeconds: 3.6,
    low: [8, 3, 1.6, 1.3, 1.1, 1, 0.5, 1, 1.1, 1.3, 1.6, 3, 8],
    high: [100, 20, 6, 2, 0.7, 0.4, 0.3, 0.4, 0.7, 2, 6, 20, 100],
  },
  duck: {
    raceSeconds: 12,
    names: ['Sir Quacks', 'Bubbles', 'Waddle', 'Turbo Beak', 'Soggy', 'Last Hope'],
    chance: [30, 22, 18, 14, 10, 6],
    returns: [3.2, 4.3, 5.3, 6.8, 9.5, 16],
  },
  baccarat: { decks: 8, player: 2, banker: 1.95, tie: 9, dealSeconds: 4.5 },
  keno: { numbers: 40, picks: 4, draws: 10, drawSeconds: 6, returns: [0, 0, 1.8, 9, 100] },
  mines: { size: 25, options: [3, 5, 10], houseFactor: 0.97 },
  tower: { rows: 8, tiles: { easy: 4, medium: 3, hard: 2 } as Record<string, number>, houseFactor: 0.97 },
  wheel: {
    spinSeconds: 5,
    colors: ['Grey', 'Blue', 'Green', 'Purple', 'Gold'],
    counts: [24, 12, 8, 4, 2],
    returns: [2, 4, 6, 12, 24],
  },
  hilo: { houseFactor: 0.98, maxGuesses: 10 },
};

export const TOTAL_DAYS = CFG.floors * CFG.daysPerFloor;

export const QUICK_MESSAGES = ['STOP BETTING', 'ALL IN', 'TRUST ME', 'WHO DID THAT?'];
export const EMOTES = ['😂', '😱', '🤑', '😭', '👍', '🔥'];
export const MEGAPHONE_LINES = [
  'ATTENTION: I HAVE A SYSTEM',
  'THE DUCKS ARE RIGGED (IN OUR FAVOUR)',
  'NOBODY PANIC. PANIC QUIETLY.',
  'I AM THE FINANCIAL ADVISOR NOW',
  'THIS IS FINE',
  'WHO WANTS TO SEE A MAGIC TRICK?',
];

export const ANIMALS = ['Fox', 'Frog', 'Owl', 'Cat', 'Bear', 'Bunny', 'Penguin', 'Axolotl'];
export const COLORS = ['#ff4d6d', '#ff9f1c', '#ffe14d', '#3ddc84', '#2ec4ff', '#7b6cff', '#ff6bd6', '#e8e8f0'];
