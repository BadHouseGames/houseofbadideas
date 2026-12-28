// Small DOM helpers and the user's local settings.

import { rankOf, suitOf } from '../shared/logic';

export function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
export function money(n: number): string {
  return '$' + Math.floor(n).toLocaleString('en-US');
}
export function mult(n: number): string {
  return (Math.floor(n * 100 + 1e-9) / 100).toFixed(2) + 'x';
}
export function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/** Replace innerHTML only when it changed, and keep keyboard focus on the same control. */
const lastHtml = new WeakMap<Element, string>();
export function setHtml(el: Element, html: string): void {
  if (lastHtml.get(el) === html) return;
  lastHtml.set(el, html);
  const act = document.activeElement as HTMLElement | null;
  const key = act && el.contains(act) ? act.getAttribute('data-k') : null;
  const inputVal = act instanceof HTMLInputElement ? act.value : null;
  el.innerHTML = html;
  if (key) {
    const again = el.querySelector<HTMLElement>(`[data-k="${CSS.escape(key)}"]`);
    if (again) {
      again.focus({ preventScroll: true });
      if (again instanceof HTMLInputElement && inputVal !== null) again.value = inputVal;
    }
  }
}

const RANKS = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];
/** A playing card. Suit symbols carry the meaning, colour is only decoration. */
export function cardHtml(c: number | null, cls = ''): string {
  if (c === null) return `<span class="card back ${cls}" aria-label="face-down card">?</span>`;
  const s = suitOf(c);
  const red = s === 1 || s === 2;
  return `<span class="card ${red ? 'red' : ''} ${cls}" aria-label="${RANKS[rankOf(c)]} ${['spades', 'hearts', 'diamonds', 'clubs'][s]}"><b>${RANKS[rankOf(c)]}</b><i>${SUITS[s]}</i></span>`;
}
export function rankCardHtml(rank: number, suit: number, cls = ''): string {
  return cardHtml(suit * 13 + (rank - 1), cls);
}

// ---------------------------------------------------------------- settings
export interface Settings { volume: number; muted: boolean; reduced: boolean }
const SKEY = 'hobi.settings';
export const settings: Settings = (() => {
  const d: Settings = {
    volume: 0.6, muted: false,
    reduced: typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
  try { Object.assign(d, JSON.parse(localStorage.getItem(SKEY) || '{}')); } catch { /* defaults */ }
  return d;
})();
export function saveSettings(): void {
  try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch { /* private mode */ }
  document.documentElement.classList.toggle('reduced', settings.reduced);
}

export function store(key: string, val?: unknown): any {
  try {
    if (val === undefined) return JSON.parse(localStorage.getItem(key) || 'null');
    if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(val));
  } catch { /* storage unavailable */ }
  return null;
}
