// The top-down casino room: original animal characters, six stations, the
// shop and the central quota board, all drawn with Canvas 2D primitives.

import { CFG, COLORS, GAME_INFO, GAME_IDS, type GameId } from '../config';
import { BOARD_POS, SHOP_POS, SPAWN_POS, STATION_POS } from '../shared/protocol';
import type { GameClient } from '../net/client';
import { clock, money, settings } from './dom';

export const GAME_HUE: Record<GameId, string> = Object.fromEntries(
  GAME_IDS.map((g, i) => [g, `hsl(${(i * 47 + 190) % 360} 95% 62%)`]),
) as Record<GameId, string>;

function rr(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

/** Eight original characters. Each has a distinct silhouette so it reads without colour. */
export function drawAnimal(c: CanvasRenderingContext2D, animal: number, color: string, x: number, y: number, r: number, bob = 0): void {
  c.save();
  c.translate(x, y + bob);
  c.lineWidth = Math.max(1.5, r * 0.1);
  c.strokeStyle = '#14101f';
  c.fillStyle = color;
  const ear = (dx: number, dy: number, w: number, h: number, round: boolean): void => {
    c.beginPath();
    if (round) c.ellipse(dx, dy, w, h, 0, 0, Math.PI * 2);
    else { c.moveTo(dx - w, dy + h * 0.6); c.lineTo(dx, dy - h); c.lineTo(dx + w, dy + h * 0.6); c.closePath(); }
    c.fill();
    c.stroke();
  };
  const body = (): void => { c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill(); c.stroke(); };
  const eye = (dx: number, dy: number, s: number): void => {
    c.fillStyle = '#fff'; c.beginPath(); c.arc(dx, dy, s, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#14101f'; c.beginPath(); c.arc(dx + s * 0.15, dy + s * 0.1, s * 0.55, 0, Math.PI * 2); c.fill();
  };
  const eyes = (s = 0.2, dy = -0.15, dx = 0.38): void => { eye(-r * dx, r * dy, r * s); eye(r * dx, r * dy, r * s); };
  const patch = (col: string, dx: number, dy: number, w: number, h: number): void => {
    c.fillStyle = col; c.beginPath(); c.ellipse(dx, dy, w, h, 0, 0, Math.PI * 2); c.fill();
  };
  const nose = (dy: number, s: number, col = '#14101f'): void => { c.fillStyle = col; c.beginPath(); c.arc(0, dy, s, 0, Math.PI * 2); c.fill(); };
  switch (animal) {
    case 0: // Fox
      ear(-r * 0.6, -r * 0.85, r * 0.35, r * 0.6, false); ear(r * 0.6, -r * 0.85, r * 0.35, r * 0.6, false);
      body(); patch('#fff', 0, r * 0.45, r * 0.6, r * 0.42); eyes(); nose(r * 0.3, r * 0.13);
      break;
    case 1: // Frog
      ear(-r * 0.5, -r * 0.8, r * 0.36, r * 0.36, true); ear(r * 0.5, -r * 0.8, r * 0.36, r * 0.36, true);
      body(); eye(-r * 0.5, -r * 0.8, r * 0.24); eye(r * 0.5, -r * 0.8, r * 0.24);
      c.strokeStyle = '#14101f'; c.beginPath(); c.arc(0, r * 0.05, r * 0.6, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
      break;
    case 2: // Owl
      ear(-r * 0.62, -r * 0.82, r * 0.22, r * 0.42, false); ear(r * 0.62, -r * 0.82, r * 0.22, r * 0.42, false);
      body(); patch('#fff', -r * 0.4, -r * 0.12, r * 0.4, r * 0.4); patch('#fff', r * 0.4, -r * 0.12, r * 0.4, r * 0.4);
      eyes(0.2, -0.12, 0.4);
      c.fillStyle = '#ffb020'; c.beginPath(); c.moveTo(-r * 0.14, r * 0.2); c.lineTo(r * 0.14, r * 0.2); c.lineTo(0, r * 0.5); c.closePath(); c.fill();
      break;
    case 3: // Cat
      ear(-r * 0.62, -r * 0.78, r * 0.3, r * 0.5, false); ear(r * 0.62, -r * 0.78, r * 0.3, r * 0.5, false);
      body(); eyes(); nose(r * 0.2, r * 0.09, '#ff8fb1');
      c.strokeStyle = '#14101f'; c.lineWidth = Math.max(1, r * 0.05);
      for (const s of [-1, 1]) for (const k of [0.12, 0.34]) { c.beginPath(); c.moveTo(s * r * 0.3, r * (0.2 + k * 0.4)); c.lineTo(s * r * 1.15, r * k); c.stroke(); }
      break;
    case 4: // Bear
      ear(-r * 0.7, -r * 0.7, r * 0.32, r * 0.32, true); ear(r * 0.7, -r * 0.7, r * 0.32, r * 0.32, true);
      body(); patch('#f3e3c8', 0, r * 0.35, r * 0.42, r * 0.32); eyes(0.15); nose(r * 0.25, r * 0.13);
      break;
    case 5: // Bunny
      ear(-r * 0.35, -r * 1.3, r * 0.22, r * 0.62, true); ear(r * 0.35, -r * 1.3, r * 0.22, r * 0.62, true);
      body(); eyes(); nose(r * 0.2, r * 0.09, '#ff8fb1');
      patch('#fff', 0, r * 0.52, r * 0.16, r * 0.14);
      break;
    case 6: // Penguin
      body(); patch('#fff', 0, r * 0.25, r * 0.62, r * 0.68); eyes(0.15, -0.3, 0.3);
      c.fillStyle = '#ff9f1c'; c.beginPath(); c.moveTo(-r * 0.2, -r * 0.02); c.lineTo(r * 0.2, -r * 0.02); c.lineTo(0, r * 0.28); c.closePath(); c.fill();
      break;
    default: // Axolotl
      c.lineWidth = Math.max(2, r * 0.16); c.strokeStyle = '#ff7eb6';
      for (const s of [-1, 1]) for (const a of [-0.5, 0, 0.5]) { c.beginPath(); c.moveTo(s * r * 0.8, -r * 0.1); c.lineTo(s * r * (1.45 - Math.abs(a) * 0.2), -r * 0.1 + a * r * 0.9); c.stroke(); }
      c.lineWidth = Math.max(1.5, r * 0.1); c.strokeStyle = '#14101f';
      body(); eyes(0.13, -0.1, 0.48);
      c.beginPath(); c.arc(0, r * 0.1, r * 0.4, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
  }
  c.restore();
}

export type Target = { type: 'station'; i: number } | { type: 'shop' } | { type: 'board' };
interface Bubble { text: string; until: number; big: boolean }

export class MapView {
  x = SPAWN_POS.x;
  y = SPAWN_POS.y;
  joy = { x: 0, y: 0 };
  private keys = new Set<string>();
  private placed = false;
  private lastSent = 0;
  private sentX = -1;
  private sentY = -1;
  private bubbles = new Map<number, Bubble>();
  private walk = 0;
  private c: CanvasRenderingContext2D;
  scale = 1;
  private ox = 0;
  private oy = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private cl: GameClient,
    private canMove: () => boolean,
    private onInteract: (t: Target) => void,
  ) {
    this.c = canvas.getContext('2d') as CanvasRenderingContext2D;
    window.addEventListener('keydown', this.kd);
    window.addEventListener('keyup', this.ku);
    window.addEventListener('blur', this.clearKeys);
    canvas.addEventListener('pointerdown', this.tap);
  }
  destroy(): void {
    window.removeEventListener('keydown', this.kd);
    window.removeEventListener('keyup', this.ku);
    window.removeEventListener('blur', this.clearKeys);
    this.canvas.removeEventListener('pointerdown', this.tap);
  }
  private clearKeys = (): void => { this.keys.clear(); };
  private typing(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
  }
  private kd = (e: KeyboardEvent): void => {
    if (this.typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
      if (this.canMove()) { this.keys.add(k); e.preventDefault(); }
    } else if (k === 'e' && this.canMove()) { this.interact(); e.preventDefault(); }
  };
  private ku = (e: KeyboardEvent): void => { this.keys.delete(e.key.toLowerCase()); };
  private tap = (e: PointerEvent): void => {
    if (!this.canMove()) return;
    const r = this.canvas.getBoundingClientRect();
    const wx = (e.clientX - r.left - this.ox) / this.scale;
    const wy = (e.clientY - r.top - this.oy) / this.scale;
    const t = this.near();
    if (!t) return;
    const p = t.type === 'station' ? STATION_POS[t.i] : t.type === 'shop' ? SHOP_POS : BOARD_POS;
    if (Math.hypot(wx - p.x, wy - p.y) < 130) this.onInteract(t);
  };
  interact(): void { const t = this.near(); if (t) this.onInteract(t); }

  near(): Target | null {
    const reach = CFG.map.reach * 1.35;
    let best: Target | null = null;
    let bd = reach;
    STATION_POS.forEach((p, i) => {
      const d = Math.hypot(this.x - p.x, this.y - p.y);
      if (d < bd && this.cl.core && this.cl.core.games[i]) { bd = d; best = { type: 'station', i }; }
    });
    const ds = Math.hypot(this.x - SHOP_POS.x, this.y - SHOP_POS.y);
    if (ds < bd) { bd = ds; best = { type: 'shop' }; }
    return best;
  }
  say(slot: number, text: string, big = false): void {
    this.bubbles.set(slot, { text, until: performance.now() + (big ? 3200 : 2400), big });
  }

  private update(dt: number): void {
    if (!this.placed) {
      const m = this.cl.movers.get(this.cl.slot);
      if (m) { this.x = m.tx; this.y = m.ty; this.placed = true; }
    }
    let dx = this.joy.x;
    let dy = this.joy.y;
    if (this.canMove()) {
      if (this.keys.has('a') || this.keys.has('arrowleft')) dx -= 1;
      if (this.keys.has('d') || this.keys.has('arrowright')) dx += 1;
      if (this.keys.has('w') || this.keys.has('arrowup')) dy -= 1;
      if (this.keys.has('s') || this.keys.has('arrowdown')) dy += 1;
    } else { dx = 0; dy = 0; this.keys.clear(); }
    const len = Math.hypot(dx, dy);
    if (len > 0.05) {
      const k = Math.min(1, len) / len;
      this.x = Math.min(CFG.map.w - 40, Math.max(40, this.x + dx * k * CFG.map.speed * dt));
      this.y = Math.min(CFG.map.h - 40, Math.max(40, this.y + dy * k * CFG.map.speed * dt));
      // Tables are solid: slide around them.
      for (const p of [...STATION_POS, BOARD_POS]) {
        const ex = (this.x - p.x) / 118;
        const ey = (this.y - p.y) / 78;
        const d = Math.hypot(ex, ey);
        if (d < 1 && d > 0.001) { this.x = p.x + (ex / d) * 118; this.y = p.y + (ey / d) * 78; }
      }
      this.walk += dt * 10;
    }
    const now = performance.now();
    if (now - this.lastSent >= 1000 / CFG.net.posHz && (Math.abs(this.x - this.sentX) > 0.5 || Math.abs(this.y - this.sentY) > 0.5)) {
      this.lastSent = now;
      this.sentX = this.x;
      this.sentY = this.y;
      this.cl.sendPos(this.x, this.y);
    }
  }

  frame(dt: number): void {
    this.update(dt);
    const cv = this.canvas;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const c = this.c;
    const W = CFG.map.w;
    const H = CFG.map.h;
    const fit = Math.min(w / W, h / H);
    this.scale = Math.max(fit, 0.55);
    const vw = w / this.scale;
    const vh = h / this.scale;
    // Show the whole room when it fits; otherwise follow the player.
    const camX = vw >= W ? (W - vw) / 2 : Math.min(W - vw, Math.max(0, this.x - vw / 2));
    const camY = vh >= H ? (H - vh) / 2 : Math.min(H - vh, Math.max(0, this.y - vh / 2));
    this.ox = -camX * this.scale;
    this.oy = -camY * this.scale;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#0b0714';
    c.fillRect(0, 0, w, h);
    c.setTransform(dpr * this.scale, 0, 0, dpr * this.scale, this.ox * dpr, this.oy * dpr);
    this.drawRoom(c);
    this.drawPlayers(c);
  }

  private drawRoom(c: CanvasRenderingContext2D): void {
    const W = CFG.map.w;
    const H = CFG.map.h;
    const core = this.cl.core;
    const t = performance.now() / 1000;
    // carpet
    c.fillStyle = '#1a1030';
    rr(c, 0, 0, W, H, 40); c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.035)';
    c.lineWidth = 2;
    for (let x = 80; x < W; x += 80) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
    for (let y = 80; y < H; y += 80) { c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }
    c.lineWidth = 8;
    c.strokeStyle = '#ff4dd2';
    c.shadowColor = '#ff4dd2';
    c.shadowBlur = 24;
    rr(c, 6, 6, W - 12, H - 12, 36); c.stroke();
    c.shadowBlur = 0;
    if (!core) return;
    const near = this.canMove() ? this.near() : null;

    // stations
    STATION_POS.forEach((p, i) => {
      const g = core.games[i];
      if (!g) return;
      const hue = GAME_HUE[g];
      const hot = near?.type === 'station' && near.i === i;
      const st = this.cl.stations[i];
      const busy = st && (st.ph === 'bet' || st.ph === 'run');
      c.fillStyle = '#231640';
      c.strokeStyle = hue;
      c.lineWidth = hot ? 9 : 6;
      c.shadowColor = hue;
      c.shadowBlur = hot ? 34 : busy && !settings.reduced ? 14 + Math.sin(t * 6) * 8 : 14;
      rr(c, p.x - 110, p.y - 70, 220, 140, 26); c.fill(); c.stroke();
      c.shadowBlur = 0;
      c.fillStyle = hue;
      c.font = '700 44px system-ui, "Segoe UI Emoji", sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(GAME_INFO[g].icon, p.x, p.y - 14);
      c.fillStyle = '#fff';
      c.font = '800 22px system-ui, sans-serif';
      c.fillText(GAME_INFO[g].name.toUpperCase(), p.x, p.y + 34);
      c.font = '600 14px system-ui, sans-serif';
      c.fillStyle = 'rgba(255,255,255,0.65)';
      c.fillText(GAME_INFO[g].shared ? 'SHARED ROUND' : 'SOLO', p.x, p.y + 56);
      if (st && st.ph === 'bet') {
        const left = Math.max(0, st.end - this.cl.hostNow());
        c.fillStyle = '#ffe14d';
        c.font = '800 18px system-ui, sans-serif';
        c.fillText('BETS ' + Math.ceil(left / 1000) + 's', p.x, p.y - 86);
      } else if (st && st.ph === 'run') {
        c.fillStyle = '#3ddc84';
        c.font = '800 18px system-ui, sans-serif';
        c.fillText('LIVE', p.x, p.y - 86);
      }
      if (hot) this.prompt(c, p.x, p.y + 104, 'E · Play ' + GAME_INFO[g].name);
    });

    // shop
    {
      const p = SHOP_POS;
      const hot = near?.type === 'shop';
      c.fillStyle = '#2a1a12';
      c.strokeStyle = '#ffb020';
      c.lineWidth = hot ? 8 : 5;
      c.shadowColor = '#ffb020';
      c.shadowBlur = hot ? 30 : 12;
      rr(c, p.x - 70, p.y - 90, 140, 180, 22); c.fill(); c.stroke();
      c.shadowBlur = 0;
      c.fillStyle = '#ffb020';
      c.font = '800 24px system-ui, sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('SHOP', p.x, p.y - 56);
      c.font = '40px system-ui, "Segoe UI Emoji", sans-serif';
      c.fillText('🎟', p.x, p.y);
      c.font = '700 18px system-ui, sans-serif';
      c.fillStyle = '#fff';
      c.fillText(core.tickets + ' Tickets', p.x, p.y + 54);
      if (hot) this.prompt(c, p.x - 40, p.y + 124, 'E · Shop & items');
    }

    // central quota board
    {
      const p = BOARD_POS;
      const ok = core.bank >= core.quota;
      const col = ok ? '#3ddc84' : '#ff4d6d';
      c.fillStyle = '#0f0a1f';
      c.strokeStyle = col;
      c.lineWidth = 6;
      c.shadowColor = col;
      c.shadowBlur = 20;
      rr(c, p.x - 110, p.y - 70, 220, 140, 20); c.fill(); c.stroke();
      c.shadowBlur = 0;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = '#fff';
      c.font = '700 15px system-ui, sans-serif';
      c.fillText(`DAY ${core.day}/${CFG.floors * CFG.daysPerFloor} · QUOTA`, p.x, p.y - 46);
      c.font = '900 34px system-ui, sans-serif';
      c.fillStyle = col;
      c.fillText(money(core.quota), p.x, p.y - 14);
      const frac = core.quota > 0 ? Math.min(1, core.bank / core.quota) : 1;
      c.fillStyle = 'rgba(255,255,255,0.12)';
      rr(c, p.x - 90, p.y + 12, 180, 14, 7); c.fill();
      c.fillStyle = col;
      rr(c, p.x - 90, p.y + 12, Math.max(14, 180 * frac), 14, 7); c.fill();
      c.fillStyle = '#fff';
      c.font = '700 15px system-ui, sans-serif';
      const left = core.phaseEnd - this.cl.hostNow();
      c.fillText((ok ? '✔ covered' : '✖ short ' + money(core.quota - core.bank)) + (core.phase === 'casino' ? ' · ' + clock(left) : ''), p.x, p.y + 46);
    }
  }

  private prompt(c: CanvasRenderingContext2D, x: number, y: number, text: string): void {
    c.font = '800 20px system-ui, sans-serif';
    const w = c.measureText(text).width + 28;
    c.fillStyle = '#ffe14d';
    rr(c, x - w / 2, y - 18, w, 36, 18); c.fill();
    c.fillStyle = '#14101f';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, x, y + 1);
  }

  private drawPlayers(c: CanvasRenderingContext2D): void {
    const now = Date.now();
    const pnow = performance.now();
    const list = this.cl.players.filter((p) => p.conn).map((p) => {
      let x: number;
      let y: number;
      let moving = false;
      if (p.slot === this.cl.slot) { x = this.x; y = this.y; moving = this.keys.size > 0 || Math.hypot(this.joy.x, this.joy.y) > 0.05; } else {
        const m = this.cl.movers.get(p.slot);
        if (!m) return null;
        // Interpolate between the last two position updates (sent ~10 times per second).
        const k = Math.min(1, (now - m.t0) / (1000 / CFG.net.posHz));
        m.x = m.fx + (m.tx - m.fx) * k;
        m.y = m.fy + (m.ty - m.fy) * k;
        x = m.x; y = m.y;
        moving = k < 1 && Math.hypot(m.tx - m.fx, m.ty - m.fy) > 1;
      }
      return { p, x, y, moving };
    }).filter((e): e is NonNullable<typeof e> => !!e).sort((a, b) => a.y - b.y);
    for (const e of list) {
      const bob = e.moving && !settings.reduced ? Math.sin(pnow / 70 + e.p.slot) * 3 : 0;
      c.fillStyle = 'rgba(0,0,0,0.35)';
      c.beginPath(); c.ellipse(e.x, e.y + 26, 22, 8, 0, 0, Math.PI * 2); c.fill();
      drawAnimal(c, e.p.animal, COLORS[e.p.color], e.x, e.y, 24, bob);
      c.font = '800 16px system-ui, sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      const label = e.p.name + (e.p.host ? ' ★' : '');
      const w = c.measureText(label).width + 14;
      c.fillStyle = e.p.slot === this.cl.slot ? 'rgba(255,225,77,0.95)' : 'rgba(10,6,20,0.8)';
      rr(c, e.x - w / 2, e.y + 36, w, 22, 11); c.fill();
      c.fillStyle = e.p.slot === this.cl.slot ? '#14101f' : '#fff';
      c.fillText(label, e.x, e.y + 48);
      const b = this.bubbles.get(e.p.slot);
      if (b) {
        if (pnow > b.until) this.bubbles.delete(e.p.slot);
        else {
          c.font = b.big ? '900 20px system-ui, sans-serif' : '34px system-ui, "Segoe UI Emoji", sans-serif';
          const bw = Math.max(54, c.measureText(b.text).width + 26);
          const by = e.y - 66;
          c.fillStyle = '#fff';
          rr(c, e.x - bw / 2, by - 24, bw, 48, 18); c.fill();
          c.beginPath(); c.moveTo(e.x - 8, by + 22); c.lineTo(e.x + 8, by + 22); c.lineTo(e.x, by + 36); c.closePath(); c.fill();
          c.fillStyle = '#14101f';
          c.fillText(b.text, e.x, by + 2);
        }
      }
    }
  }
}
