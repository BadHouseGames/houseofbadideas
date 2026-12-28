// The 12 station panels: rules, bet controls, game UI, animation and history.
// Results always come from the host; everything here only displays them.

import { CFG, COLORS, GAME_INFO, type GameId } from '../config';
import * as L from '../shared/logic';
import { cryptoRng, seededVisual } from '../shared/rng';
import type { Core } from '../shared/protocol';
import type { GameClient } from '../net/client';
import { cardHtml, esc, money, mult, rankCardHtml, settings } from './dom';
import { sfx } from './audio';
import { GAME_HUE } from './map';

export interface PanelUI {
  amt: number; risk: L.PlinkoRisk; mines: number; diff: string; auto: string; keno: number[];
  rules: boolean; err: string; errAt: number;
}
export const newPanelUI = (): PanelUI => ({ amt: 0, risk: 'low', mines: 3, diff: 'medium', auto: '', keno: [], rules: false, err: '', errAt: 0 });

export interface PanelCtx { cl: GameClient; i: number; st: any; g: GameId; ui: PanelUI; core: Core; me: number; now: number; refresh: () => void }

const RULES: Record<GameId, string> = {
  blackjack: 'Beat the dealer without going over 21. J/Q/K = 10, Ace = 1 or 11. Win 2x, natural blackjack 2.5x, push 1x. Double: first two cards, one card only. Split: equal values, once. 12 s per decision, timeout = Stand. Dealer stands on 17+.',
  roulette: 'European wheel, single zero. One number 36x · red/black, odd/even, 1-18/19-36 2x · dozen or column 3x. Zero loses everything except a bet on 0. Tap a cell to drop a chip of the current amount.',
  slots: 'Three reels, one line. 3 Cherries 5x · 3 Lemons 10x · 3 Bells 15x · 3 Stars 60x · 3 Sevens 400x · exactly two Cherries 1.5x. Three Skulls lose AND set off the alarm.',
  crash: 'The rocket climbs from 1.00x. Cash out before it explodes or lose the stake. Optional auto cash-out (min 1.01x). At 50x everyone is paid. Walking away sets auto cash-out to 1.01x.',
  plinko: 'The ball falls 12 rows, left or right 50/50. Edges pay most. Low risk: 0.5x to 8x. High risk: 0.3x to 100x. Up to 5 balls at once.',
  duck: 'Six ducks, 12 seconds. Bet on one or more winners. Favourites pay less: Sir Quacks 3.2x ... Last Hope 16x.',
  baccarat: 'Bet on the Player hand, the Banker hand or a Tie. Closest to 9 wins (10/J/Q/K = 0, Ace = 1, last digit counts). Player 2x · Banker 1.95x · Tie 9x. On a tie, Player/Banker bets are returned.',
  keno: 'Pick exactly 4 numbers from 1-40 (or Quick Pick). 10 numbers are drawn. 4 hits 100x · 3 hits 9x · 2 hits 1.8x.',
  mines: '5x5 grid with 3, 5 or 10 hidden mines. Every safe tile raises the return. Cash out any time after one safe tile; a mine loses the stake. 20 s per move, then auto cash-out (or refund).',
  tower: 'Climb 8 rows. One tile per row is a trap. Easy 4 tiles, Medium 3, Hard 2. Cash out after any row; the top pays automatically. 20 s per move.',
  wheel: '50 segments. Grey 24 seg 2x · Blue 12 seg 4x · Green 8 seg 6x · Purple 4 seg 12x · Gold 2 seg 24x. Bet on one or more colours.',
  hilo: 'Guess whether the next card is higher or lower (ties count for you, except on Ace and King). Each correct guess multiplies the return. Cash out any time after one correct guess; auto cash-out after 10.',
};
const SLOT_GLYPH = ['🍒', '🍋', '🔔', '⭐', '7', '💀'];
const WHEEL_HEX = ['#9aa0b4', '#2ec4ff', '#3ddc84', '#b06cff', '#ffcf33'];
const WHEEL_MARK = ['●', '■', '▲', '◆', '★'];
const DUCK_HEX = ['#ffe14d', '#2ec4ff', '#ff9f1c', '#ff4d6d', '#3ddc84', '#b06cff'];

// ---------------------------------------------------------------- helpers
export function betLimits(core: Core, cl: GameClient): { min: number; max: number } {
  const allIn = !!cl.me()?.items.some((it) => it.id === 'allin' && it.armed);
  return { min: core.minBet, max: Math.max(0, Math.min(core.bank, allIn ? core.bank : core.maxBet)) };
}
export function clampAmt(x: PanelCtx): number {
  const { min, max } = betLimits(x.core, x.cl);
  let a = Math.floor(Number(x.ui.amt) || 0);
  if (a < min) a = min;
  if (a > max && max >= min) a = max;
  x.ui.amt = a;
  return a;
}
function pl(x: PanelCtx, slot: number): string {
  const p = x.cl.player(slot);
  if (!p) return '<span class="pl">?</span>';
  return `<span class="pl${slot === x.me ? ' me' : ''}" style="--c:${COLORS[p.color]}">${esc(p.name)}</span>`;
}
function send(x: PanelCtx, a: string, extra: Record<string, unknown> = {}, quiet = false): void {
  void x.cl.game(a, extra).then((r) => {
    if (!r.ok) { x.ui.err = r.err || 'Refused'; x.ui.errAt = Date.now(); sfx.deny(); } else if (!quiet) sfx.bet();
    x.refresh();
  });
}
const btn = (act: string, label: string, attrs = '', cls = ''): string =>
  `<button class="b ${cls}" data-act="${act}" data-k="${act}${attrs.replace(/[^a-z0-9]/gi, '')}" ${attrs}>${label}</button>`;
function secs(ms: number): number { return Math.max(0, Math.ceil(ms / 1000)); }
function open(x: PanelCtx): boolean { return x.core.phase === 'casino' && x.now >= x.core.freezeUntil; }

function betRow(x: PanelCtx): string {
  const { min, max } = betLimits(x.core, x.cl);
  const a = clampAmt(x);
  const dis = open(x) ? '' : 'disabled';
  return `<div class="betrow" role="group" aria-label="Bet amount">
    ${btn('amt', 'min', `data-v="min" ${dis}`)}${btn('amt', '−', `data-v="dec" ${dis} aria-label="decrease"`)}
    <label class="amt">$<input type="number" inputmode="numeric" data-k="amt" data-in="amt" min="${min}" max="${max}" step="${min}" value="${a}" aria-label="Bet amount" ${dis}></label>
    ${btn('amt', '+', `data-v="inc" ${dis} aria-label="increase"`)}${btn('amt', '10%', `data-v="p10" ${dis}`)}${btn('amt', '25%', `data-v="p25" ${dis}`)}${btn('amt', 'max', `data-v="max" ${dis}`)}
    <span class="lim">min ${money(min)} · max ${money(max)}</span></div>`;
}
function sharedStatus(x: PanelCtx, runText: string): string {
  const st = x.st;
  if (x.core.phase === 'closing') return st.ph === 'run' ? runText : '<b>Casino closed.</b> No new bets.';
  if (x.now < x.core.freezeUntil) return `<b>🛑 BRAKE!</b> Bets frozen for ${secs(x.core.freezeUntil - x.now)}s`;
  if (st.ph === 'idle') return 'Place a bet to open a 10 second betting window.';
  if (st.ph === 'bet') {
    const here = x.cl.players.filter((p) => p.conn && p.st === x.i);
    return `Bets close in <b>${secs(st.end - x.now)}s</b> · confirmed ${st.conf.length}/${here.length}`;
  }
  if (st.ph === 'run') return runText;
  return 'Round over. Next round opens in a moment.';
}
function confirmBtn(x: PanelCtx): string {
  if (x.st.ph !== 'bet') return '';
  return x.st.conf.includes(x.me) ? '<span class="ok">✔ Confirmed</span>' : btn('confirm', '✔ Confirm (start early)');
}
function hist(items: string[]): string {
  return `<div class="hist" aria-label="Last results"><span>Last 10:</span> ${items.length ? items.join(' ') : '<i>none yet</i>'}</div>`;
}
function soloHist(x: PanelCtx): string {
  return hist((x.st.hist as any[]).map((h) => `<em class="${h.m > 1 ? 'w' : h.m < 1 ? 'l' : ''}">${mult(h.m)}</em>`));
}
function myBetsLine(x: PanelCtx, label: (k: any) => string): string {
  const bets = (x.st.bets as any[]) || [];
  if (!bets.length) return '<div class="bets"><i>No bets yet.</i></div>';
  return `<div class="bets">${bets.map((b) => `<span class="chip" style="--c:${COLORS[x.cl.player(b.s)?.color ?? 0]}">${pl(x, b.s)} ${money(b.a)} → ${label(b.k)}</span>`).join('')}</div>`;
}

// ---------------------------------------------------------------- per-game HTML
function blackjack(x: PanelCtx): string {
  const st = x.st;
  const mine = (st.seats as any[]).find((s) => s.s === x.me);
  const dealer: number[] = st.dealer;
  const dv = dealer.length ? L.bjValue(dealer).total : 0;
  let h = `<div class="status">${sharedStatus(x, 'Hands in play - 12 s per decision.')}</div>
    <div class="bjdealer"><span class="lbl">Dealer${st.ph === 'res' ? ` · ${dv > 21 ? 'BUST' : dv}` : ''}</span>
    ${dealer.map((c) => cardHtml(c)).join('')}${st.hole ? cardHtml(null) : ''}${!dealer.length ? '<i>waiting for bets</i>' : ''}</div><div class="bjseats">`;
  for (const s of st.seats as any[]) {
    h += `<div class="seat${s.s === x.me ? ' mine' : ''}">${pl(x, s.s)}`;
    s.hands.forEach((hd: any, k: number) => {
      const v = hd.c.length ? L.bjValue(hd.c) : null;
      const badge = hd.m < 0 ? (v && v.total > 21 ? '<em class="l">BUST</em>' : hd.done ? '<em>stand</em>' : st.ph === 'run' && s.cur === k ? `<em class="act">▶ ${secs(s.dl - x.now)}s</em>` : '')
        : hd.m >= 2.5 ? '<em class="w">BLACKJACK ✔</em>' : hd.m >= 2 ? '<em class="w">WIN ✔</em>' : hd.m === 1 ? '<em>PUSH</em>' : '<em class="l">LOSE ✖</em>';
      h += `<div class="hand">${hd.c.map((c: number) => cardHtml(c, 'sm')).join('')} <span class="tot">${v ? v.total : ''}</span> <span class="stk">${money(hd.a)}</span> ${badge}</div>`;
    });
    h += '</div>';
  }
  h += '</div>';
  if (st.ph === 'run' && mine && mine.cur < mine.hands.length) {
    const hd = mine.hands[mine.cur];
    h += `<div class="actions">${btn('bj', 'Hit', 'data-a="hit"', 'big')}${btn('bj', 'Stand', 'data-a="stand"', 'big')}
      ${hd.c.length === 2 ? btn('bj', `Double (+${money(hd.a)})`, 'data-a="double"') : ''}
      ${mine.hands.length === 1 && L.bjCanSplit(hd.c) ? btn('bj', `Split (+${money(hd.a)})`, 'data-a="split"') : ''}</div>`;
  } else if (st.ph === 'idle' || st.ph === 'bet') {
    h += mine ? `<div class="actions"><span>Your bet: <b>${money(mine.hands[0].a)}</b></span> ${confirmBtn(x)}</div>`
      : betRow(x) + `<div class="actions">${btn('bet', `Deal me in · ${money(x.ui.amt)}`, open(x) ? '' : 'disabled', 'big go')} ${confirmBtn(x)}</div>`;
  }
  return h + hist((st.hist as any[]).map((r) => `<em>${r}</em>`));
}

function rouletteCell(x: PanelCtx, key: string, label: string, cls: string): string {
  const chips = (x.st.bets as any[]).filter((b) => b.k === key);
  const bySlot = new Map<number, number>();
  for (const b of chips) bySlot.set(b.s, (bySlot.get(b.s) || 0) + b.a);
  const dots = [...bySlot].map(([s, a]) => `<u style="--c:${COLORS[x.cl.player(s)?.color ?? 0]}" title="${esc(x.cl.player(s)?.name || '')} ${money(a)}">${esc((x.cl.player(s)?.name || '?')[0])}</u>`).join('');
  const win = (x.st.ph === 'res') && L.rouletteMult(key, x.st.res) > 0;
  const can = (x.st.ph === 'idle' || x.st.ph === 'bet') && open(x);
  return `<button class="rc ${cls}${win ? ' hit' : ''}" data-act="pool" data-key="${key}" data-k="rc${key}" ${can ? '' : 'disabled'} aria-label="${esc(label)} ${cls}">${label}${dots ? `<span class="dots">${dots}</span>` : ''}</button>`;
}
function roulette(x: PanelCtx): string {
  const st = x.st;
  let grid = `<div class="rgrid">${rouletteCell(x, 'n0', '0', 'zero')}`;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 12; col++) {
      const n = col * 3 + (3 - row);
      grid += rouletteCell(x, 'n' + n, (L.ROULETTE_RED.has(n) ? '◆' : '●') + n, L.ROULETTE_RED.has(n) ? 'red' : 'black');
    }
    grid += rouletteCell(x, 'c' + (3 - row), '2:1', 'out');
  }
  grid += '</div><div class="rout">'
    + rouletteCell(x, 'd1', '1st 12', 'out') + rouletteCell(x, 'd2', '2nd 12', 'out') + rouletteCell(x, 'd3', '3rd 12', 'out')
    + rouletteCell(x, 'low', '1-18', 'out') + rouletteCell(x, 'even', 'Even', 'out') + rouletteCell(x, 'red', '◆ Red', 'red')
    + rouletteCell(x, 'black', '● Black', 'black') + rouletteCell(x, 'odd', 'Odd', 'out') + rouletteCell(x, 'high', '19-36', 'out') + '</div>';
  const mine = (st.bets as any[]).filter((b) => b.s === x.me);
  const total = mine.reduce((s, b) => s + b.a, 0);
  return `<div class="status">${sharedStatus(x, 'No more bets - the wheel is spinning!')}${st.ph === 'res' ? ` Result: <b>${st.res}</b>` : ''}</div>
    ${grid}${betRow(x)}<div class="actions"><span>Your chips: <b>${money(total)}</b> (${mine.length})</span>
    ${st.ph === 'bet' && mine.length ? btn('clear', 'Take my chips back') : ''} ${confirmBtn(x)}</div>`
    + hist((st.hist as number[]).map((n) => `<em class="${n === 0 ? 'zero' : L.ROULETTE_RED.has(n) ? 'red' : 'black'}">${n === 0 ? '' : L.ROULETTE_RED.has(n) ? '◆' : '●'}${n}</em>`));
}

function slots(x: PanelCtx): string {
  const s = x.st.ses[x.me];
  const busy = s && !s.done;
  const last = s && s.done ? (s.m > 0 ? `<em class="w">${mult(s.m)} · +${money(L.payout(s.a, s.m) - s.a)}</em>` : '<em class="l">No win</em>') : '';
  return `<div class="status">${busy ? 'Spinning...' : 'Solo game - spin whenever you like.'} ${last}</div>${betRow(x)}
    <div class="actions">${btn('spin', `SPIN · ${money(x.ui.amt)}`, busy || !open(x) ? 'disabled' : '', 'big go')}</div>`
    + hist((x.st.hist as any[]).map((h) => `<em class="${h.m > 0 ? 'w' : ''}">${h.r.map((r: number) => SLOT_GLYPH[r]).join('')}</em>`));
}

function crash(x: PanelCtx): string {
  const st = x.st;
  const mine = (st.bets as any[]).find((b) => b.s === x.me);
  const m = st.ph === 'run' ? L.crashMultAt(x.now - st.t0) : 1;
  let act = '';
  if (st.ph === 'run' && mine && !mine.out) act = btn('cash', `CASH OUT · ${money(L.payout(mine.a, L.floor2(m)))}`, '', 'big go');
  else if (st.ph === 'idle' || st.ph === 'bet') {
    act = mine ? `<span>On board: <b>${money(mine.a)}</b>${mine.auto ? ` · auto ${mult(mine.auto)}` : ' · manual'}</span> ${confirmBtn(x)}`
      : `${btn('bet', `Board the rocket · ${money(x.ui.amt)}`, open(x) ? '' : 'disabled', 'big go')} ${confirmBtn(x)}`;
  }
  const list = (st.bets as any[]).map((b) => `<span class="chip" style="--c:${COLORS[x.cl.player(b.s)?.color ?? 0]}">${pl(x, b.s)} ${money(b.a)} ${b.out ? `<em class="w">✔ ${mult(b.out)}</em>` : st.ph === 'res' ? '<em class="l">✖ boom</em>' : b.auto ? `auto ${mult(b.auto)}` : ''}</span>`).join('');
  return `<div class="status">${sharedStatus(x, 'Rocket in flight - cash out before it explodes!')}${st.ph === 'res' ? ` Exploded at <b>${mult(st.point)}</b>` : ''}</div>
    <div class="bets">${list || '<i>No passengers yet.</i>'}</div>
    ${!mine && (st.ph === 'idle' || st.ph === 'bet') ? betRow(x) + `<div class="betrow"><label class="amt">Auto cash-out at <input type="number" data-k="auto" data-in="auto" min="1.01" max="50" step="0.1" placeholder="off" value="${esc(x.ui.auto)}" aria-label="Auto cash-out multiplier">x</label><span class="lim">optional, min 1.01x</span></div>` : ''}
    <div class="actions">${act}</div>` + hist((st.hist as number[]).map((p) => `<em class="${p >= 2 ? 'w' : 'l'}">${mult(p)}</em>`));
}

function plinko(x: PanelCtx): string {
  const mineBalls = (x.st.balls as any[]).filter((b) => b.s === x.me).length;
  return `<div class="status">Solo game, everyone can watch. Your balls in play: <b>${mineBalls}/${CFG.plinko.maxBalls}</b></div>
    <div class="seg" role="group" aria-label="Risk">${(['low', 'high'] as const).map((r) => `<button class="b ${x.ui.risk === r ? 'on' : ''}" data-act="risk" data-v="${r}" data-k="risk${r}" aria-pressed="${x.ui.risk === r}">${r === 'low' ? 'Low risk (max 8x)' : 'High risk (max 100x)'}</button>`).join('')}</div>
    ${betRow(x)}<div class="actions">${btn('drop', `DROP · ${money(x.ui.amt)}`, mineBalls >= CFG.plinko.maxBalls || !open(x) ? 'disabled' : '', 'big go')}</div>`
    + hist((x.st.hist as any[]).map((h) => `<em class="${h.m > 1 ? 'w' : h.m < 1 ? 'l' : ''}">${h.m}x</em>`));
}

function duck(x: PanelCtx): string {
  const st = x.st;
  const can = (st.ph === 'idle' || st.ph === 'bet') && open(x);
  const ducks = CFG.duck.names.map((n, d) => {
    const outD = (st.out as number[]).includes(d);
    return `<button class="b duck${outD ? ' outd' : ''}${st.ph === 'res' && st.res === d ? ' hit' : ''}" style="--c:${DUCK_HEX[d]}" data-act="pool" data-key="${d}" data-k="duck${d}" ${can && !outD ? '' : 'disabled'}>
      <b>${d + 1}. ${esc(n)}</b><span>${CFG.duck.chance[d]}% · ${CFG.duck.returns[d]}x${outD ? ' · ✖ OUT' : ''}</span></button>`;
  }).join('');
  return `<div class="status">${sharedStatus(x, 'They are off! 12 seconds of pure waddle.')}${st.ph === 'res' ? ` Winner: <b>${esc(CFG.duck.names[st.res])}</b>` : ''}</div>
    <div class="ducks">${ducks}</div>${betRow(x)}${myBetsLine(x, (k) => esc(CFG.duck.names[k]))}
    <div class="actions"><span>Tap a duck to bet ${money(x.ui.amt)} on it.</span> ${confirmBtn(x)}</div>`
    + hist((st.hist as number[]).map((d) => `<em style="color:${DUCK_HEX[d]}">${d + 1}.${esc(CFG.duck.names[d])}</em>`));
}

function baccarat(x: PanelCtx): string {
  const st = x.st;
  const r = st.res as { P: number[]; B: number[]; win: string } | null;
  const can = (st.ph === 'idle' || st.ph === 'bet') && open(x);
  let table = '<div class="bacc"><div><span class="lbl">Player hand</span><i>-</i></div><div><span class="lbl">Banker hand</span><i>-</i></div></div>';
  let done = false;
  if (r) {
    // Reveal order: P1, B1, P2, B2, P3, B3 - one card every 600 ms.
    const order: ['P' | 'B', number][] = [['P', 0], ['B', 0], ['P', 1], ['B', 1]];
    if (r.P[2] !== undefined) order.push(['P', 2]);
    if (r.B[2] !== undefined) order.push(['B', 2]);
    const shown = st.ph === 'res' || settings.reduced ? order.length : Math.min(order.length, Math.floor((x.now - st.t0) / 600) + 1);
    done = shown >= order.length;
    const vis = { P: [] as number[], B: [] as number[] };
    order.slice(0, shown).forEach(([side, k]) => vis[side].push(r[side][k]));
    const side = (k: 'P' | 'B', name: string): string => `<div class="${done && r.win === k ? 'hit' : ''}"><span class="lbl">${name} · ${L.baccScore(vis[k])}</span>${vis[k].map((c) => cardHtml(c)).join('')}</div>`;
    table = `<div class="bacc">${side('P', 'Player hand')}${side('B', 'Banker hand')}</div>`;
  }
  const names: Record<string, string> = { P: 'Player', B: 'Banker', T: 'Tie' };
  return `<div class="status">${sharedStatus(x, 'Cards are being dealt...')}${r && done ? ` Result: <b>${names[r.win]}${r.win === 'T' ? ' (Player/Banker bets returned)' : ' wins'}</b>` : ''}</div>
    ${table}${betRow(x)}<div class="actions">
    ${btn('pool', `Player · 2x`, `data-key="P" ${can ? '' : 'disabled'}`, 'big')}${btn('pool', `Tie · 9x`, `data-key="T" ${can ? '' : 'disabled'}`, 'big')}${btn('pool', `Banker · 1.95x`, `data-key="B" ${can ? '' : 'disabled'}`, 'big')}</div>
    ${myBetsLine(x, (k) => names[k])}<div class="actions">${confirmBtn(x)}</div>`
    + hist((st.hist as string[]).map((w) => `<em class="${w === 'T' ? '' : 'w'}">${w}</em>`));
}

function keno(x: PanelCtx): string {
  const st = x.st;
  const mine = (st.bets as any[]).find((b) => b.s === x.me);
  const picks: number[] = mine ? mine.k : x.ui.keno;
  const draw: number[] = st.res || [];
  const shown = st.ph === 'res' || settings.reduced ? draw.length : Math.min(draw.length, Math.floor((x.now - st.t0) / 600) + 1);
  const seen = draw.slice(0, st.ph === 'run' || st.ph === 'res' ? shown : 0);
  const can = !mine && (st.ph === 'idle' || st.ph === 'bet');
  let grid = '<div class="kgrid">';
  for (let n = 1; n <= CFG.keno.numbers; n++) {
    const p = picks.includes(n);
    const d = seen.includes(n);
    grid += `<button class="kc${p ? ' pick' : ''}${d ? ' drawn' : ''}${p && d ? ' hit' : ''}" data-act="kpick" data-n="${n}" data-k="k${n}" ${can ? '' : 'disabled'} aria-pressed="${p}">${n}${p && d ? '✔' : ''}</button>`;
  }
  grid += '</div>';
  const hits = picks.filter((n) => seen.includes(n)).length;
  return `<div class="status">${sharedStatus(x, `Drawing... ${seen.length}/10`)}${mine && seen.length ? ` Your hits: <b>${hits}</b>${st.ph === 'res' ? ` → ${L.kenoMult(hits)}x` : ''}` : ''}</div>
    ${grid}${mine ? `<div class="actions"><span>Your ticket: <b>${picks.join(', ')}</b> for ${money(mine.a)}</span> ${confirmBtn(x)}</div>`
      : betRow(x) + `<div class="actions"><span>Picked ${x.ui.keno.length}/4</span>${btn('kquick', 'Quick Pick', can ? '' : 'disabled')}
        ${btn('kbet', `Buy ticket · ${money(x.ui.amt)}`, can && x.ui.keno.length === 4 && open(x) ? '' : 'disabled', 'big go')} ${confirmBtn(x)}</div>`}
    <div class="bets">${(st.bets as any[]).map((b) => `<span class="chip" style="--c:${COLORS[x.cl.player(b.s)?.color ?? 0]}">${pl(x, b.s)} ${money(b.a)}: ${b.k.join(' ')}</span>`).join('')}</div>`
    + hist((st.hist as number[][]).slice(0, 3).map((d) => `<em>${d.join(' ')}</em>`));
}

function timer(x: PanelCtx, s: any): string {
  return s && !s.over ? `<span class="tmr">⏱ ${secs(s.dl - x.now)}s</span>` : '';
}
function overLine(s: any): string {
  if (!s || !s.over) return '';
  const o = s.over;
  if (o.refund) return '<em>Timed out - stake refunded.</em>';
  if (o.paid > 0) return `<em class="w">✔ Cashed out ${mult(o.mult)} → ${money(o.paid)}${o.auto ? ' (auto)' : ''}</em>`;
  return `<em class="l">✖ Lost ${money(s.a)}</em>`;
}
function mines(x: PanelCtx): string {
  const s = x.st.ses[x.me];
  const live = s && !s.over;
  let grid = '<div class="mgrid">';
  for (let i = 0; i < CFG.mines.size; i++) {
    let cls = '';
    let label = '';
    if (s) {
      if (s.open.includes(i)) { cls = 'safe'; label = '💎'; }
      else if (s.over && s.over.hit === i) { cls = 'boom'; label = '💥'; }
      else if (s.mines && s.mines.includes(i)) { cls = 'mine'; label = '💣'; }
      else if (s.det.includes(i)) { cls = 'flag'; label = '🚩'; }
    }
    grid += `<button class="mc ${cls}" data-act="mpick" data-i="${i}" data-k="m${i}" ${live && !cls ? '' : 'disabled'} aria-label="tile ${i + 1} ${cls || 'hidden'}">${label}</button>`;
  }
  grid += '</div>';
  const ctl = live
    ? `<div class="actions"><span>Now <b>${mult(s.mult)}</b> (${money(L.payout(s.a, s.mult))}) · next <b>${s.next ? mult(s.next) : '-'}</b></span> ${timer(x, s)}
       ${btn('cash', `Cash out · ${money(L.payout(s.a, s.mult))}`, s.open.length ? '' : 'disabled', 'big go')}</div>`
    : `<div class="seg" role="group" aria-label="Mines">${CFG.mines.options.map((m) => `<button class="b ${x.ui.mines === m ? 'on' : ''}" data-act="mopt" data-v="${m}" data-k="mo${m}" aria-pressed="${x.ui.mines === m}">${m} mines · first tile ${mult(L.minesMult(1, m))}</button>`).join('')}</div>
       ${betRow(x)}<div class="actions">${btn('mstart', `Start · ${money(x.ui.amt)}`, open(x) ? '' : 'disabled', 'big go')}</div>`;
  return `<div class="status">${live ? `${s.m} mines hidden. Pick a tile.` : 'Solo game.'} ${overLine(s)}</div>${grid}${ctl}` + soloHist(x);
}

function tower(x: PanelCtx): string {
  const s = x.st.ses[x.me];
  const live = s && !s.over;
  const n = s ? s.n : CFG.tower.tiles[x.ui.diff];
  let grid = '<div class="tgrid">';
  for (let row = CFG.tower.rows - 1; row >= 0; row--) {
    const cur = live && s.picks.length === row;
    grid += `<div class="trow${cur ? ' cur' : ''}"><span class="tm">${mult(L.towerMult(row + 1, n))}</span>`;
    for (let i = 0; i < n; i++) {
      let cls = '';
      let label = '';
      if (s) {
        if (s.picks[row] === i) { cls = 'safe'; label = '✔'; }
        else if (s.over && s.over.row === row && s.over.hit === i) { cls = 'boom'; label = '💥'; }
        else if (s.traps && s.traps[row] === i) { cls = 'mine'; label = '☠'; }
      }
      grid += `<button class="tc ${cls}" data-act="tpick" data-i="${i}" data-k="t${row}_${i}" ${cur ? '' : 'disabled'} aria-label="row ${row + 1} tile ${i + 1} ${cls}">${label}</button>`;
    }
    grid += '</div>';
  }
  grid += '</div>';
  const ctl = live
    ? `<div class="actions"><span>Now <b>${mult(s.mult)}</b> · next <b>${s.next ? mult(s.next) : '-'}</b></span> ${timer(x, s)}
       ${btn('cash', `Cash out · ${money(L.payout(s.a, s.mult))}`, s.picks.length ? '' : 'disabled', 'big go')}</div>`
    : `<div class="seg" role="group" aria-label="Difficulty">${Object.keys(CFG.tower.tiles).map((d) => `<button class="b ${x.ui.diff === d ? 'on' : ''}" data-act="topt" data-v="${d}" data-k="to${d}" aria-pressed="${x.ui.diff === d}">${d} · ${CFG.tower.tiles[d]} tiles · top ${mult(L.towerMult(CFG.tower.rows, CFG.tower.tiles[d]))}</button>`).join('')}</div>
       ${betRow(x)}<div class="actions">${btn('tstart', `Climb · ${money(x.ui.amt)}`, open(x) ? '' : 'disabled', 'big go')}</div>`;
  return `<div class="status">${live ? 'Pick one tile in the glowing row.' : 'Solo game.'} ${overLine(s)}</div>${grid}${ctl}` + soloHist(x);
}

function wheel(x: PanelCtx): string {
  const st = x.st;
  const can = (st.ph === 'idle' || st.ph === 'bet') && open(x);
  const won = st.ph === 'res' ? L.WHEEL_LAYOUT[st.res] : -1;
  const cols = CFG.wheel.colors.map((n, k) => `<button class="b wcol${won === k ? ' hit' : ''}" style="--c:${WHEEL_HEX[k]}" data-act="pool" data-key="${k}" data-k="wc${k}" ${can ? '' : 'disabled'}>
    <b>${WHEEL_MARK[k]} ${n}</b><span>${CFG.wheel.returns[k]}x · ${CFG.wheel.counts[k]}/50</span></button>`).join('');
  return `<div class="status">${sharedStatus(x, 'The wheel is spinning!')}${won >= 0 ? ` Landed on <b>${WHEEL_MARK[won]} ${CFG.wheel.colors[won]}</b>` : ''}</div>
    <div class="ducks">${cols}</div>${betRow(x)}${myBetsLine(x, (k) => `${WHEEL_MARK[k]} ${CFG.wheel.colors[k]}`)}
    <div class="actions"><span>Tap a colour to bet ${money(x.ui.amt)} on it.</span> ${confirmBtn(x)}</div>`
    + hist((st.hist as number[]).map((k) => `<em style="color:${WHEEL_HEX[k]}">${WHEEL_MARK[k]}${CFG.wheel.colors[k]}</em>`));
}

function hilo(x: PanelCtx): string {
  const s = x.st.ses[x.me];
  const live = s && !s.over;
  let body = '<div class="hl"><i>Start a game to draw a card.</i></div>';
  if (s) {
    const trail = (s.trail as number[]).map((r) => rankCardHtml(r, 0, 'sm')).join('');
    body = `<div class="hl"><div class="trail">${trail}</div>${rankCardHtml(s.card, s.suit, 'xl')}</div>`;
  }
  let ctl: string;
  if (live) {
    const opts = L.hiloOptions(s.card).map((o) => {
      const nm = s.mult * (CFG.hilo.houseFactor / o.p);
      return btn('hguess', `${o.o === 'hi' ? '▲' : o.o === 'lo' ? '▼' : '='} ${o.label}<small>${Math.round(o.p * 100)}% → ${mult(nm)} (${money(L.payout(s.a, nm))})</small>`, `data-o="${o.o}"`, 'big');
    }).join('');
    ctl = `<div class="actions">${opts}</div><div class="actions"><span>Streak ${s.k}/${CFG.hilo.maxGuesses} · now <b>${mult(s.mult)}</b></span> ${timer(x, s)}
      ${btn('cash', `Cash out · ${money(L.payout(s.a, s.mult))}`, s.k ? '' : 'disabled', 'go')}</div>`;
  } else ctl = betRow(x) + `<div class="actions">${btn('hstart', `Draw a card · ${money(x.ui.amt)}`, open(x) ? '' : 'disabled', 'big go')}</div>`;
  return `<div class="status">${live ? 'Higher or lower? Ace is low, King is high.' : 'Solo game.'} ${overLine(s)}</div>${body}${ctl}` + soloHist(x);
}

const HTML: Record<GameId, (x: PanelCtx) => string> = { blackjack, roulette, slots, crash, plinko, duck, baccarat, keno, mines, tower, wheel, hilo };
const HAS_CANVAS: GameId[] = ['roulette', 'slots', 'crash', 'plinko', 'duck', 'wheel'];
export const panelHasCanvas = (g: GameId): boolean => HAS_CANVAS.includes(g);

export function panelHtml(x: PanelCtx): string {
  const err = x.ui.err && Date.now() - x.ui.errAt < 3500 ? `<div class="err" role="alert">⚠ ${esc(x.ui.err)}</div>` : '';
  return `<div class="rules ${x.ui.rules ? 'open' : ''}"><button class="b sm" data-act="rules" data-k="rules" aria-expanded="${x.ui.rules}">${x.ui.rules ? 'Hide rules' : '? Rules'}</button>${x.ui.rules ? `<p>${esc(RULES[x.g])}</p>` : ''}</div>${err}${HTML[x.g](x)}`;
}

/** Handle a click on a [data-act] element inside the panel. */
export function panelClick(x: PanelCtx, act: string, d: DOMStringMap): void {
  const ui = x.ui;
  const { min, max } = betLimits(x.core, x.cl);
  const amt = clampAmt(x);
  switch (act) {
    case 'rules': ui.rules = !ui.rules; break;
    case 'amt': {
      const bank = x.core.bank;
      if (d.v === 'min') ui.amt = min;
      else if (d.v === 'max') ui.amt = max;
      else if (d.v === 'dec') ui.amt = amt - min;
      else if (d.v === 'inc') ui.amt = amt + min;
      else if (d.v === 'p10') ui.amt = Math.floor(bank * 0.1);
      else if (d.v === 'p25') ui.amt = Math.floor(bank * 0.25);
      clampAmt(x);
      sfx.click();
      break;
    }
    case 'confirm': send(x, 'confirm', {}, true); break;
    case 'bet': {
      const extra: Record<string, unknown> = { amt };
      if (x.g === 'crash') { const a = parseFloat(ui.auto); if (Number.isFinite(a) && a > 0) extra.auto = a; }
      send(x, 'bet', extra);
      break;
    }
    case 'pool': {
      const key: unknown = x.g === 'roulette' || x.g === 'baccarat' ? d.key : Number(d.key);
      send(x, 'bet', { amt, key });
      break;
    }
    case 'clear': send(x, 'clear', {}, true); break;
    case 'bj': send(x, String(d.a), {}, true); sfx.click(); break;
    case 'spin': send(x, 'spin', { amt }); break;
    case 'cash': send(x, 'cash', {}, true); break;
    case 'risk': ui.risk = d.v === 'high' ? 'high' : 'low'; break;
    case 'drop': send(x, 'drop', { amt, risk: ui.risk }); break;
    case 'kpick': {
      const n = Number(d.n);
      if (ui.keno.includes(n)) ui.keno = ui.keno.filter((v) => v !== n);
      else if (ui.keno.length < CFG.keno.picks) ui.keno = [...ui.keno, n].sort((a, b) => a - b);
      sfx.click();
      break;
    }
    case 'kquick': {
      ui.keno = L.kenoQuickPick(cryptoRng());
      sfx.click();
      break;
    }
    case 'kbet': send(x, 'bet', { amt, key: ui.keno }); break;
    case 'mopt': ui.mines = Number(d.v); break;
    case 'mstart': send(x, 'start', { amt, mines: ui.mines }); break;
    case 'mpick': send(x, 'pick', { i: Number(d.i) }, true); sfx.click(); break;
    case 'topt': ui.diff = String(d.v); break;
    case 'tstart': send(x, 'start', { amt, diff: ui.diff }); break;
    case 'tpick': send(x, 'pick', { i: Number(d.i) }, true); sfx.click(); break;
    case 'hstart': send(x, 'start', { amt }); break;
    case 'hguess': send(x, 'guess', { o: d.o }, true); sfx.click(); break;
  }
  x.refresh();
}

// ---------------------------------------------------------------- canvases
const ease = (t: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
function progress(x: PanelCtx, ms: number): number {
  if (x.st.ph === 'res') return 1;
  if (x.st.ph !== 'run') return 0;
  return settings.reduced ? 1 : Math.min(1, Math.max(0, (x.now - x.st.t0) / ms));
}

function drawRoulette(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const st = x.st;
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(w, h) / 2 - 8;
  const n = L.ROULETTE_WHEEL.length;
  const seg = (Math.PI * 2) / n;
  const t = progress(x, CFG.roulette.spinSeconds * 1000);
  const e = ease(t);
  const live = st.ph === 'run' || st.ph === 'res';
  const rot = live ? Math.PI * 2 * 2 * (1 - e) : (settings.reduced ? 0 : performance.now() / 6000);
  c.save();
  c.translate(cx, cy);
  c.rotate(rot);
  for (let k = 0; k < n; k++) {
    const num = L.ROULETTE_WHEEL[k];
    c.beginPath();
    c.moveTo(0, 0);
    c.arc(0, 0, R, k * seg - seg / 2, k * seg + seg / 2);
    c.closePath();
    c.fillStyle = num === 0 ? '#1faa59' : L.ROULETTE_RED.has(num) ? '#d7263d' : '#1d1a2b';
    c.fill();
    c.strokeStyle = '#ffd86b';
    c.lineWidth = 1;
    c.stroke();
    c.save();
    c.rotate(k * seg);
    c.fillStyle = '#fff';
    c.font = `700 ${Math.max(9, R * 0.1)}px system-ui, sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(String(num), R * 0.86, 0);
    c.restore();
  }
  c.beginPath(); c.arc(0, 0, R * 0.62, 0, Math.PI * 2); c.fillStyle = '#2b1d4d'; c.fill(); c.strokeStyle = '#ffd86b'; c.lineWidth = 3; c.stroke();
  c.restore();
  if (live && typeof st.res === 'number') {
    // The ball always comes to rest on the host's number.
    const idx = L.ROULETTE_WHEEL.indexOf(st.res);
    const ang = idx * seg + rot - Math.PI * 2 * 5 * (1 - e);
    const br = R * (0.98 - 0.26 * e);
    c.beginPath();
    c.arc(cx + Math.cos(ang) * br, cy + Math.sin(ang) * br, Math.max(4, R * 0.05), 0, Math.PI * 2);
    c.fillStyle = '#fff';
    c.shadowColor = '#fff';
    c.shadowBlur = 10;
    c.fill();
    c.shadowBlur = 0;
    if (t >= 1) {
      c.fillStyle = '#fff';
      c.font = `900 ${R * 0.42}px system-ui, sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(st.res), cx, cy);
    }
  }
}

function drawWheel(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const st = x.st;
  const cx = w / 2;
  const cy = h / 2 + 6;
  const R = Math.min(w, h) / 2 - 14;
  const n = L.WHEEL_LAYOUT.length;
  const seg = (Math.PI * 2) / n;
  const t = progress(x, CFG.wheel.spinSeconds * 1000);
  const e = ease(t);
  const live = (st.ph === 'run' || st.ph === 'res') && typeof st.res === 'number';
  const rot = live ? -Math.PI / 2 - (st.res + 0.5) * seg + Math.PI * 2 * 4 * (1 - e) : (settings.reduced ? 0 : performance.now() / 5000);
  c.save();
  c.translate(cx, cy);
  c.rotate(rot);
  for (let k = 0; k < n; k++) {
    c.beginPath();
    c.moveTo(0, 0);
    c.arc(0, 0, R, k * seg, (k + 1) * seg);
    c.closePath();
    c.fillStyle = WHEEL_HEX[L.WHEEL_LAYOUT[k]];
    c.fill();
    c.strokeStyle = '#14101f';
    c.lineWidth = 1.5;
    c.stroke();
    c.save();
    c.rotate((k + 0.5) * seg);
    c.fillStyle = '#14101f';
    c.font = `700 ${Math.max(8, R * 0.09)}px system-ui, sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(WHEEL_MARK[L.WHEEL_LAYOUT[k]], R * 0.88, 0);
    c.restore();
  }
  c.beginPath(); c.arc(0, 0, R * 0.2, 0, Math.PI * 2); c.fillStyle = '#14101f'; c.fill();
  c.restore();
  c.fillStyle = '#fff';
  c.beginPath(); c.moveTo(cx - 10, cy - R - 12); c.lineTo(cx + 10, cy - R - 12); c.lineTo(cx, cy - R + 10); c.closePath(); c.fill();
}

function drawSlots(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const s = x.st.ses[x.me];
  const rw = Math.min(110, (w - 40) / 3);
  const x0 = (w - rw * 3 - 20) / 2;
  const spinMs = CFG.slots.spinSeconds * 1000;
  for (let k = 0; k < 3; k++) {
    const rx = x0 + k * (rw + 10);
    c.fillStyle = '#fff';
    c.strokeStyle = '#ffcf33';
    c.lineWidth = 4;
    c.beginPath(); c.roundRect(rx, 20, rw, h - 40, 14); c.fill(); c.stroke();
    let sym = k; // idle display
    let blur = false;
    if (s) {
      const stopAt = s.t0 + spinMs * (0.55 + k * 0.2);
      if (!s.done && x.now < stopAt && !settings.reduced) { sym = Math.floor(x.now / 70 + k * 2) % SLOT_GLYPH.length; blur = true; } else sym = s.r[k];
    }
    c.fillStyle = sym === 4 ? '#d7263d' : '#14101f';
    c.font = `900 ${Math.min(rw * 0.6, h * 0.42)}px system-ui, "Segoe UI Emoji", sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.globalAlpha = blur ? 0.55 : 1;
    c.fillText(SLOT_GLYPH[sym], rx + rw / 2, h / 2 + 4);
    c.globalAlpha = 1;
  }
  c.strokeStyle = 'rgba(255,77,109,0.8)';
  c.lineWidth = 3;
  c.beginPath(); c.moveTo(x0 - 8, h / 2); c.lineTo(x0 + rw * 3 + 28, h / 2); c.stroke();
}

function drawCrash(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const st = x.st;
  const pad = 30;
  const flying = st.ph === 'run';
  const tSec = flying ? Math.max(0, (x.now - st.t0) / 1000) : st.ph === 'res' ? L.crashMsFor(st.point) / 1000 : 0;
  const m = flying ? L.crashMultAt(x.now - st.t0) : st.ph === 'res' ? st.point : 1;
  const tMax = Math.max(6, tSec * 1.15);
  const mMax = Math.max(2, m * 1.15);
  const px = (t: number): number => pad + (t / tMax) * (w - pad * 2);
  const py = (v: number): number => h - pad - ((v - 1) / (mMax - 1)) * (h - pad * 2);
  c.strokeStyle = 'rgba(255,255,255,0.18)';
  c.lineWidth = 1;
  c.beginPath(); c.moveTo(pad, pad / 2); c.lineTo(pad, h - pad); c.lineTo(w - pad / 2, h - pad); c.stroke();
  const boom = st.ph === 'res';
  c.strokeStyle = boom ? '#ff4d6d' : '#3ddc84';
  c.lineWidth = 4;
  c.beginPath();
  for (let i = 0; i <= 60; i++) {
    const t = (tSec * i) / 60;
    const v = Math.exp(CFG.crash.growth * t);
    if (i === 0) c.moveTo(px(t), py(v)); else c.lineTo(px(t), py(v));
  }
  c.stroke();
  c.font = '30px system-ui, "Segoe UI Emoji", sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(boom ? '💥' : '🚀', px(tSec), py(Math.exp(CFG.crash.growth * tSec)) - 4);
  c.fillStyle = boom ? '#ff4d6d' : '#fff';
  c.font = `900 ${Math.min(64, h * 0.3)}px system-ui, sans-serif`;
  c.fillText(st.ph === 'idle' || st.ph === 'bet' ? '1.00x' : mult(m), w / 2, h * 0.36);
  if (boom) { c.font = '800 18px system-ui, sans-serif'; c.fillText('EXPLODED', w / 2, h * 0.36 + 40); }
}

function drawPlinko(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const rows = CFG.plinko.rows;
  const top = 14;
  const bot = h - 34;
  const dy = (bot - top) / rows;
  const dx = Math.min((w - 20) / (rows + 1), dy * 1.25);
  const cx = w / 2;
  c.fillStyle = 'rgba(255,255,255,0.75)';
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k <= r + 1; k++) {
      c.beginPath();
      c.arc(cx + (k - (r + 1) / 2) * dx, top + (r + 0.5) * dy, 2.6, 0, Math.PI * 2);
      c.fill();
    }
  }
  const table = CFG.plinko[x.ui.risk];
  c.font = `700 ${Math.max(8, dx * 0.34)}px system-ui, sans-serif`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  for (let s = 0; s <= rows; s++) {
    const sx = cx + (s - rows / 2) * dx;
    c.fillStyle = table[s] >= 2 ? '#ffcf33' : table[s] >= 1 ? '#3ddc84' : '#ff6b81';
    c.beginPath(); c.roundRect(sx - dx * 0.46, bot + 4, dx * 0.92, 22, 5); c.fill();
    c.fillStyle = '#14101f';
    c.fillText(String(table[s]), sx, bot + 16);
  }
  const dur = CFG.plinko.dropSeconds * 1000;
  for (const b of x.st.balls as any[]) {
    const p = settings.reduced ? 1 : Math.min(1, Math.max(0, (x.now - b.t0) / dur));
    const f = p * rows;
    const row = Math.min(rows - 1, Math.floor(f));
    const frac = Math.min(1, f - row);
    let rights = 0;
    for (let i = 0; i < row; i++) rights += b.path[i];
    const from = rights - row / 2;
    const to = rights + b.path[row] - (row + 1) / 2;
    const bx = cx + (from + (to - from) * frac) * dx;
    const by = top + (row + frac) * dy - Math.sin(frac * Math.PI) * dy * 0.25;
    c.beginPath();
    c.arc(bx, by, 6.5, 0, Math.PI * 2);
    c.fillStyle = COLORS[x.cl.player(b.s)?.color ?? 0];
    c.fill();
    c.strokeStyle = '#14101f';
    c.lineWidth = 2;
    c.stroke();
  }
}

/** Cosmetic race: every client computes the same motion from the seed, and it always ends with the host's winner. */
export function duckProgress(seed: number, winner: number, d: number, s: number): number {
  const rnd = seededVisual((seed ^ ((d + 1) * 2654435761)) >>> 0);
  const order = seededVisual(seed >>> 0);
  const second = (winner + 1 + Math.floor(order() * 5)) % 6; // one rival for a close finish
  const finish = d === winner ? 0.9 : d === second ? 0.915 : 0.93 + rnd() * 0.07;
  const amp = (0.22 + rnd() * 0.28) * (rnd() < 0.5 ? -1 : 1);
  const waves = 1 + rnd() * 1.6;
  const slipAt = 0.25 + rnd() * 0.5;
  const slip = rnd() < 0.6 ? 0.05 + rnd() * 0.05 : 0;
  const u = Math.min(1, Math.max(0, s / finish));
  const wob = amp * Math.sin(Math.PI * 2 * waves * u) * u * (1 - u);
  const dip = slip * Math.exp(-Math.pow((u - slipAt) / 0.05, 2)) * (1 - u) * 4 * u;
  return Math.min(1, Math.max(0, u + wob - dip));
}
function drawDuck(x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number): void {
  const st = x.st;
  const lanes = CFG.duck.names.length;
  const lh = h / lanes;
  const x0 = 34;
  const x1 = w - 34;
  const live = (st.ph === 'run' || st.ph === 'res') && typeof st.res === 'number';
  const s = live ? progress(x, CFG.duck.raceSeconds * 1000) : 0;
  c.fillStyle = '#12365c';
  c.fillRect(0, 0, w, h);
  c.strokeStyle = '#fff';
  c.setLineDash([6, 6]);
  c.lineWidth = 3;
  c.beginPath(); c.moveTo(x1, 0); c.lineTo(x1, h); c.stroke();
  c.setLineDash([]);
  for (let d = 0; d < lanes; d++) {
    const y = lh * (d + 0.5);
    c.strokeStyle = 'rgba(255,255,255,0.12)';
    c.lineWidth = 1;
    c.beginPath(); c.moveTo(0, lh * (d + 1)); c.lineTo(w, lh * (d + 1)); c.stroke();
    const outD = (st.out as number[]).includes(d);
    const p = live && !outD ? duckProgress(st.seed, st.res, d, s) : 0;
    const dxp = x0 + (x1 - x0) * p;
    const bobY = live && s < 1 && !settings.reduced ? Math.sin(performance.now() / 90 + d * 1.7) * 2 : 0;
    c.globalAlpha = outD ? 0.3 : 1;
    c.fillStyle = DUCK_HEX[d];
    c.strokeStyle = '#14101f';
    c.lineWidth = 2;
    c.beginPath(); c.ellipse(dxp - 6, y + bobY + 3, 15, 10, 0, 0, Math.PI * 2); c.fill(); c.stroke();
    c.beginPath(); c.arc(dxp + 8, y + bobY - 7, 8, 0, Math.PI * 2); c.fill(); c.stroke();
    c.fillStyle = '#ff7a00';
    c.beginPath(); c.moveTo(dxp + 15, y + bobY - 8); c.lineTo(dxp + 24, y + bobY - 5); c.lineTo(dxp + 15, y + bobY - 2); c.closePath(); c.fill();
    c.fillStyle = '#14101f';
    c.beginPath(); c.arc(dxp + 10, y + bobY - 9, 1.6, 0, Math.PI * 2); c.fill();
    c.font = '800 11px system-ui, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(String(d + 1), dxp - 6, y + bobY + 4);
    c.globalAlpha = 1;
    c.fillStyle = 'rgba(255,255,255,0.75)';
    c.font = '600 11px system-ui, sans-serif';
    c.textAlign = 'left';
    c.fillText(CFG.duck.names[d] + (outD ? ' ✖' : '') + (live && s >= 1 && st.res === d ? ' 👑 WINNER' : ''), 4, y - lh * 0.32);
  }
}

const DRAW: Partial<Record<GameId, (x: PanelCtx, c: CanvasRenderingContext2D, w: number, h: number) => void>> = {
  roulette: drawRoulette, wheel: drawWheel, slots: drawSlots, crash: drawCrash, plinko: drawPlinko, duck: drawDuck,
};
export function drawPanel(x: PanelCtx, cv: HTMLCanvasElement): void {
  const fn = DRAW[x.g];
  if (!fn) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const c = cv.getContext('2d') as CanvasRenderingContext2D;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  fn(x, c, w, h);
}
export function panelTitle(g: GameId): string {
  return `<span style="color:${GAME_HUE[g]}">${GAME_INFO[g].icon}</span> ${GAME_INFO[g].name}`;
}
