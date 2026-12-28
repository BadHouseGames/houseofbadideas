// Everything you see once you are in a room: lobby, casino map, HUD, station
// panel, shop, vote and end screen. The UI is a pure view of the host state.

import { ANIMALS, CFG, COLORS, EMOTES, GAME_INFO, ITEM_IDS, ITEM_INFO, QUICK_MESSAGES, MEGAPHONE_LINES, TOTAL_DAYS, type GameId } from '../config';
import type { GameClient } from '../net/client';
import type { Core } from '../shared/protocol';
import { loanAmount } from '../shared/logic';
import { seededVisual } from '../shared/rng';
import { sfx } from './audio';
import { clock, esc, money, saveSettings, setHtml, settings, store } from './dom';
import { MapView, drawAnimal, type Target } from './map';
import { drawPanel, newPanelUI, panelClick, panelHasCanvas, panelHtml, panelTitle, type PanelCtx, type PanelUI } from './panels';

export interface RoomOpts { isHost: boolean; inviteUrl: string; onExit: () => void; notice?: () => string }

const ENDINGS: Record<string, { title: string; text: string; icon: string }> = {
  escaped: { title: 'YOU ESCAPED', icon: '🚪💨', text: 'Debt paid. You walk out with the money and most of your dignity.' },
  legendary: { title: 'LEGENDARY WIN', icon: '👑🪙', text: 'One coin. Double the money. They will sing songs about this terrible decision.' },
  ruined: { title: 'RUINED', icon: '💸🕳️', text: 'The loan shark keeps everything. Including the furniture.' },
};

export class RoomUI {
  private el: HTMLElement;
  private map: MapView;
  private q = <T extends HTMLElement>(s: string): T => this.el.querySelector(s) as T;
  private feed: { text: string; kind: string; at: number }[] = [];
  private uis = new Map<string, PanelUI>();
  private raf = 0;
  private last = performance.now();
  private timer: any;
  private lastPhase = '';
  private shopInfo = false;
  private settingsOpen = false;
  private fxUntil = 0;
  private copied = 0;
  private disposed = false;
  private lastTickSec = -1;

  constructor(root: HTMLElement, private cl: GameClient, private opts: RoomOpts) {
    root.innerHTML = `<div class="room">
      <canvas class="map" aria-label="Casino floor"></canvas>
      <div class="hud" role="status"></div>
      <div class="banners" aria-live="assertive"></div>
      <div class="feed" aria-live="polite" aria-label="Live feed"></div>
      <div class="side"></div>
      <div class="touch"><div class="joy" aria-hidden="true"><i></i></div><button class="b ebtn" data-act="interact" aria-label="Interact">E</button></div>
      <section class="panelwrap" hidden aria-label="Game table"><div class="panel"><header></header><canvas class="pc" hidden></canvas><div class="pbody"></div></div></section>
      <div class="overlay" hidden></div>
      <div class="fx" aria-live="assertive"></div>
    </div>`;
    this.el = root.firstElementChild as HTMLElement;
    this.map = new MapView(this.q<HTMLCanvasElement>('.map'), cl, () => this.canMove(), (t) => this.interact(t));
    this.el.addEventListener('click', this.onClick);
    this.el.addEventListener('input', this.onInput);
    window.addEventListener('keydown', this.onKey);
    document.addEventListener('visibilitychange', this.onVis);
    this.setupJoystick();
    cl.on('state', () => this.render());
    cl.on('status', () => this.render());
    cl.on('ev', (e: any) => this.onEvent(e));
    this.timer = setInterval(() => this.render(), 200);
    const loop = (t: number): void => {
      if (this.disposed) return;
      const dt = Math.min(0.1, (t - this.last) / 1000);
      this.last = t;
      this.map.frame(dt);
      const x = this.panelCtx();
      if (x && panelHasCanvas(x.g)) drawPanel(x, this.q<HTMLCanvasElement>('.pc'));
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
    this.render();
  }
  destroy(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    clearInterval(this.timer);
    this.map.destroy();
    window.removeEventListener('keydown', this.onKey);
    document.removeEventListener('visibilitychange', this.onVis);
  }

  // ------------------------------------------------------------ state helpers
  private get core(): Core | null { return this.cl.core; }
  private inRun(): boolean { const p = this.core?.phase; return p === 'casino' || p === 'closing'; }
  private canMove(): boolean {
    const me = this.cl.me();
    return !!this.core && this.core.phase !== 'lobby' && this.core.phase !== 'end' && !!me && me.st < 0 && !this.shopInfo && this.q('.overlay').hidden;
  }
  private panelCtx(): PanelCtx | null {
    const core = this.core;
    const me = this.cl.me();
    if (!core || !me || me.st < 0 || !this.inRun()) return null;
    const st = this.cl.stations[me.st];
    if (!st) return null;
    const key = core.floor + ':' + me.st;
    let ui = this.uis.get(key);
    if (!ui) { ui = newPanelUI(); ui.amt = core.minBet; this.uis.set(key, ui); }
    return { cl: this.cl, i: me.st, st, g: st.g as GameId, ui, core, me: me.slot, now: this.cl.hostNow(), refresh: () => this.render() };
  }
  private interact(t: Target): void {
    if (!this.canMove()) return;
    if (t.type === 'station') {
      if (!this.inRun()) { this.toast('The tables open after the briefing.'); return; }
      void this.cl.act('join', { i: t.i }).then((r) => { if (!r.ok) this.toast(r.err || 'Cannot join'); else sfx.click(); });
    } else if (t.type === 'shop') { this.shopInfo = true; this.render(); }
  }
  private toast(text: string): void {
    this.feed.push({ text, kind: 'me', at: Date.now() });
    this.render();
  }

  // ------------------------------------------------------------ input
  private onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      if (this.settingsOpen) { this.settingsOpen = false; this.render(); }
      else if (this.shopInfo) { this.shopInfo = false; this.render(); }
      else if ((this.cl.me()?.st ?? -1) >= 0) void this.cl.act('leave');
      e.preventDefault();
    }
  };
  private onVis = (): void => {
    if (this.opts.isHost) void this.cl.act('hidden', { v: document.hidden });
  };
  private onInput = (e: Event): void => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset.in;
    if (!k) return;
    const x = this.panelCtx();
    if (k === 'amt' && x) x.ui.amt = Math.floor(Number(t.value) || 0);
    else if (k === 'auto' && x) x.ui.auto = t.value;
    else if (k === 'vol') { settings.volume = Number(t.value); saveSettings(); }
    else if (k === 'name') {
      this.cl.profile.name = t.value;
      store('hobi.profile', this.cl.profile);
      clearTimeout((this as any)._nt);
      (this as any)._nt = setTimeout(() => void this.cl.act('profile', { name: t.value }), 400);
    }
  };
  private onClick = (e: Event): void => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b || (b as HTMLButtonElement).disabled) return;
    const act = b.dataset.act as string;
    const d = b.dataset;
    if (b.closest('.pbody')) {
      const x = this.panelCtx();
      if (x) panelClick(x, act, d);
      return;
    }
    const cl = this.cl;
    const say = (p: Promise<{ ok: boolean; err?: string }>): void => { void p.then((r) => { if (!r.ok && r.err) { this.toast(r.err); sfx.deny(); } }); };
    switch (act) {
      case 'interact': this.map.interact(); break;
      case 'closePanel': void cl.act('leave'); break;
      case 'ready': say(cl.act('ready', { v: !cl.me()?.ready })); sfx.click(); break;
      case 'start': say(cl.act('start')); break;
      case 'kick': say(cl.act('kick', { slot: Number(d.v) })); break;
      case 'animal': cl.profile.animal = Number(d.v); store('hobi.profile', cl.profile); say(cl.act('profile', { animal: Number(d.v) })); break;
      case 'color': cl.profile.color = Number(d.v); store('hobi.profile', cl.profile); say(cl.act('profile', { color: Number(d.v) })); break;
      case 'copy':
        void navigator.clipboard?.writeText(this.opts.inviteUrl).then(() => { this.copied = Date.now(); this.render(); }, () => undefined);
        break;
      case 'item': {
        const it = cl.me()?.items[Number(d.v)];
        const extra: Record<string, unknown> = { i: Number(d.v) };
        if (it?.id === 'megaphone') extra.arg = Math.floor(seededVisual(Date.now() >>> 0)() * MEGAPHONE_LINES.length);
        say(cl.act('item', extra));
        sfx.click();
        break;
      }
      case 'emote': say(cl.act('emote', { i: Number(d.v) })); break;
      case 'quick': say(cl.act('quick', { i: Number(d.v) })); break;
      case 'loan': say(cl.act('loan')); break;
      case 'buy': void cl.act('buy', { i: Number(d.v) }).then((r) => { if (r.ok) sfx.coin(); else { this.toast(r.err || 'Cannot buy'); sfx.deny(); } }); break;
      case 'shopReady': say(cl.act('shopReady', { v: !this.core?.shopReady.includes(cl.slot) })); break;
      case 'closeShop': this.shopInfo = false; break;
      case 'vote': say(cl.act('vote', { v: d.v })); sfx.click(); break;
      case 'again': say(cl.act('again')); break;
      case 'exit': this.opts.onExit(); return;
      case 'settings': this.settingsOpen = !this.settingsOpen; break;
      case 'mute': settings.muted = !settings.muted; saveSettings(); break;
      case 'reduced': settings.reduced = !settings.reduced; saveSettings(); break;
    }
    this.render();
  };
  private setupJoystick(): void {
    const joy = this.q('.joy');
    const knob = joy.firstElementChild as HTMLElement;
    let id = -1;
    const move = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      const r = joy.getBoundingClientRect();
      let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
      let dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
      const len = Math.hypot(dx, dy);
      if (len > 1) { dx /= len; dy /= len; }
      this.map.joy.x = dx; this.map.joy.y = dy;
      knob.style.transform = `translate(${dx * 32}px, ${dy * 32}px)`;
    };
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      id = -1;
      this.map.joy.x = 0; this.map.joy.y = 0;
      knob.style.transform = '';
    };
    joy.addEventListener('pointerdown', (e) => { id = e.pointerId; joy.setPointerCapture(id); move(e); e.preventDefault(); });
    joy.addEventListener('pointermove', move);
    joy.addEventListener('pointerup', up);
    joy.addEventListener('pointercancel', up);
  }

  // ------------------------------------------------------------ events from the host
  private onEvent(e: any): void {
    const name = (slot: number): string => this.cl.player(slot)?.name || 'Someone';
    switch (e.k) {
      case 'feed':
        this.feed.push({ text: String(e.text), kind: String(e.kind), at: Date.now() });
        if (e.kind === 'ticket') sfx.coin();
        break;
      case 'res': {
        const net = e.paid - e.stake;
        const notes = (e.notes as string[]).length ? ' · ' + (e.notes as string[]).join(' · ') : '';
        if (net > 0) { this.flash('win', `✔ +${money(net)}${notes}`); if (e.paid >= e.stake * 5) sfx.bigWin(); else sfx.win(); }
        else if (net < 0) { this.flash('lose', `✖ −${money(-net)}${notes}`); if (e.g === 'crash') sfx.boom(); else sfx.lose(); }
        else this.flash('', `Stake back: ${money(e.paid)}`);
        break;
      }
      case 'emote': this.map.say(e.slot, EMOTES[e.i]); sfx.pop(); break;
      case 'quick':
        this.map.say(e.slot, QUICK_MESSAGES[e.i], true);
        this.feed.push({ text: `${name(e.slot)}: ${QUICK_MESSAGES[e.i]}`, kind: 'chat', at: Date.now() });
        sfx.pop();
        break;
      case 'megaphone': this.banner('mega', `📣 ${esc(name(e.slot))}: ${esc(MEGAPHONE_LINES[e.i])}`, 4200); sfx.mega(); break;
      case 'alarm': this.banner('alarm', `🚨 SKULL ALARM 🚨<small>${esc(name(e.slot))} hit three skulls</small>`, 3600); sfx.alarm(); break;
    }
    if (this.feed.length > 40) this.feed.splice(0, this.feed.length - 40);
    this.render();
  }
  private flash(cls: string, text: string): void {
    const fx = this.q('.fx');
    const d = document.createElement('div');
    d.className = 'toast ' + cls;
    d.textContent = text;
    fx.appendChild(d);
    setTimeout(() => d.remove(), 2600);
    const panel = this.q('.panel');
    if (cls) {
      panel.classList.remove('flash-win', 'flash-lose');
      void panel.offsetWidth;
      panel.classList.add('flash-' + cls);
    }
    if (cls === 'win' && !settings.reduced) {
      const rnd = seededVisual(Date.now() >>> 0); // decoration only
      for (let i = 0; i < 18; i++) {
        const s = document.createElement('i');
        s.className = 'confetti';
        s.textContent = ['★', '●', '◆', '▲'][i % 4];
        s.style.left = 30 + rnd() * 40 + '%';
        s.style.color = COLORS[i % COLORS.length];
        s.style.setProperty('--dx', (rnd() * 2 - 1) * 240 + 'px');
        s.style.setProperty('--dy', -(120 + rnd() * 260) + 'px');
        fx.appendChild(s);
        setTimeout(() => s.remove(), 1300);
      }
    }
  }
  private banner(cls: string, html: string, ms: number): void {
    const fx = this.q('.fx');
    const d = document.createElement('div');
    d.className = 'bigbanner ' + cls;
    d.innerHTML = html;
    fx.appendChild(d);
    this.fxUntil = Date.now() + ms;
    setTimeout(() => d.remove(), ms);
  }

  // ------------------------------------------------------------ rendering
  private render(): void {
    if (this.disposed) return;
    const core = this.core;
    const cl = this.cl;
    const overlay = this.q('.overlay');
    if (cl.status === 'closed') {
      overlay.hidden = false;
      setHtml(overlay, `<div class="card center" role="alertdialog"><h2>${cl.closeReason === 'host-left' ? 'The host left' : cl.closeReason === 'full' ? 'Room is full' : 'Disconnected'}</h2>
        <p>${esc(cl.closeText || 'The connection was closed.')}</p>${btn('exit', 'Back to the menu', '', 'big go')}</div>`);
      this.q('.panelwrap').hidden = true;
      return;
    }
    if (!core) {
      overlay.hidden = false;
      setHtml(overlay, '<div class="card center"><h2>Connecting…</h2><p>Shaking hands with the host.</p></div>');
      return;
    }
    if (core.phase !== this.lastPhase) {
      if (this.lastPhase) sfx.phase();
      this.lastPhase = core.phase;
      if (core.phase !== 'casino' && core.phase !== 'closing') this.shopInfo = false;
      if (core.phase === 'briefing' && core.day % CFG.daysPerFloor === 1) this.uis.clear();
    }
    this.el.classList.toggle('inlobby', core.phase === 'lobby');
    this.renderHud(core);
    this.renderBanners(core);
    this.renderFeed();
    this.renderSide(core);
    this.renderPanel();
    this.renderOverlay(core);
    this.drawAvatars();
    // last-10-seconds tick
    if (core.phase === 'casino') {
      const s = Math.ceil((core.phaseEnd - cl.hostNow()) / 1000);
      if (s <= 10 && s > 0 && s !== this.lastTickSec) { this.lastTickSec = s; sfx.tick(); }
    }
  }

  private renderHud(core: Core): void {
    const hud = this.q('.hud');
    if (core.phase === 'lobby') { setHtml(hud, ''); return; }
    const left = core.phaseEnd ? core.phaseEnd - this.cl.hostNow() : 0;
    const ok = core.bank >= core.quota;
    const phase: Record<string, string> = { briefing: 'Briefing', casino: 'Casino open', closing: 'Closing', payment: 'Payment', shop: 'Shop', vote: 'Vote', flip: 'Coin flip', end: 'The end' };
    setHtml(hud, `
      <div class="stat"><span>Day</span><b>${core.day}/${TOTAL_DAYS}</b><small>Floor ${core.floor + 1}</small></div>
      <div class="stat bank"><span>Shared bank</span><b>${money(core.bank)}</b></div>
      <div class="stat ${ok ? 'good' : 'bad'}"><span>Quota</span><b>${money(core.quota)}</b><small>${ok ? '✔ covered' : '✖ need ' + money(core.quota - core.bank)}</small></div>
      <div class="stat time ${core.phase === 'casino' && left < 30000 ? 'bad' : ''}"><span>${phase[core.phase]}</span><b>${core.phaseEnd ? clock(left) : '--'}</b></div>
      <div class="stat"><span>Active stakes</span><b>${money(core.stakes)}</b></div>
      <div class="stat"><span>Tickets</span><b>🎟 ${core.tickets}</b></div>
      <div class="hudbtns">${btn('settings', '⚙', 'aria-label="Settings"')}</div>
      ${this.settingsOpen ? this.settingsHtml() : ''}`);
  }
  private settingsHtml(): string {
    return `<div class="settings card" role="dialog" aria-label="Settings">
      ${btn('mute', settings.muted ? '🔇 Sound off' : '🔊 Sound on', `aria-pressed="${settings.muted}"`)}
      <label>Volume <input type="range" min="0" max="1" step="0.05" value="${settings.volume}" data-in="vol" data-k="vol"></label>
      ${btn('reduced', settings.reduced ? '✔ Reduced motion' : 'Reduced motion: off', `aria-pressed="${settings.reduced}"`)}
      <div class="plist">${this.cl.players.map((p) => `<span class="pl" style="--c:${COLORS[p.color]}">${esc(p.name)}${p.host ? ' ★' : ''} <small>${p.conn ? p.ping + ' ms' : 'offline'}</small></span>`).join('')}</div>
      <p class="hint">WASD / arrows: move · E: interact · Esc: leave table</p>
      ${btn('exit', 'Leave room')}</div>`;
  }
  private renderBanners(core: Core): void {
    const now = this.cl.hostNow();
    let h = '';
    if (this.cl.status === 'reconnecting') h += '<div class="bn bad">Connection lost - trying to rejoin…</div>';
    if (core.hostHidden && !this.opts.isHost) h += '<div class="bn warn">The host’s tab is in the background - the game may stutter.</div>';
    const note = this.opts.notice?.();
    if (note) h += `<div class="bn warn">${esc(note)}</div>`;
    if (core.phase === 'casino' && now < core.freezeUntil) h += `<div class="bn warn">🛑 BRAKE! No new bets for ${Math.ceil((core.freezeUntil - now) / 1000)}s</div>`;
    if (core.phase === 'closing') h += '<div class="bn warn">Closing time - no new bets. Active rounds are finishing.</div>';
    if (core.loan === 'offer') {
      const l = loanAmount(core.quota);
      h += `<div class="bn bad">Broke! The loan shark offers ONE emergency loan: +${money(l.receive)} now, +${money(l.owe)} on ${core.day >= TOTAL_DAYS ? "today's" : "tomorrow's"} quota. ${btn('loan', 'Take the loan', '', 'go')}</div>`;
    }
    setHtml(this.q('.banners'), h);
  }
  private renderFeed(): void {
    const now = Date.now();
    const lines = this.feed.filter((f) => now - f.at < 14000).slice(-7);
    setHtml(this.q('.feed'), lines.map((f) => `<div class="f ${esc(f.kind)}">${esc(f.text)}</div>`).join(''));
  }
  private renderSide(core: Core): void {
    const side = this.q('.side');
    if (core.phase === 'lobby' || core.phase === 'end') { setHtml(side, ''); return; }
    const me = this.cl.me();
    const items = (me?.items || []).map((it, i) => {
      const info = ITEM_INFO[it.id];
      return `<button class="b item ${it.armed ? 'on' : ''}" data-act="item" data-v="${i}" data-k="item${i}" title="${esc(info.desc)}" aria-label="${esc(info.name)}: ${esc(info.desc)}">
        <span class="ic">${info.icon}</span><b>${esc(info.name)}</b><small>${info.kind === 'armed' ? (it.armed ? '✔ ARMED - tap to disarm' : 'tap to arm') : 'tap to use'}</small></button>`;
    }).join('') || '<span class="hint">No items. Earn Tickets, visit the shop.</span>';
    setHtml(side, `<div class="items" aria-label="Your items">${items}</div>
      <div class="emotes" aria-label="Emotes">${EMOTES.map((e, i) => `<button class="b em" data-act="emote" data-v="${i}" data-k="em${i}" aria-label="emote ${i + 1}">${e}</button>`).join('')}</div>
      <div class="quick" aria-label="Quick messages">${QUICK_MESSAGES.map((m, i) => `<button class="b sm" data-act="quick" data-v="${i}" data-k="q${i}">${esc(m)}</button>`).join('')}</div>`);
  }
  private renderPanel(): void {
    const wrap = this.q('.panelwrap');
    const x = this.panelCtx();
    if (!x) { if (!wrap.hidden) wrap.hidden = true; return; }
    if (wrap.hidden) { wrap.hidden = false; this.q('.panel').classList.remove('flash-win', 'flash-lose'); }
    const here = this.cl.players.filter((p) => p.conn && p.st === x.i);
    setHtml(this.q('.panel header'), `<h2>${panelTitle(x.g)}</h2><span class="here">${here.map((p) => `<span class="pl" style="--c:${COLORS[p.color]}">${esc(p.name)}</span>`).join('')}</span>
      <button class="b sm" data-act="closePanel" data-k="closePanel">Leave (Esc)</button>`);
    const cv = this.q<HTMLCanvasElement>('.pc');
    cv.hidden = !panelHasCanvas(x.g);
    cv.dataset.g = x.g;
    setHtml(this.q('.pbody'), panelHtml(x));
  }

  private renderOverlay(core: Core): void {
    const o = this.q('.overlay');
    const left = core.phaseEnd ? Math.max(0, core.phaseEnd - this.cl.hostNow()) : 0;
    let h = '';
    switch (core.phase) {
      case 'lobby': h = this.lobbyHtml(core); break;
      case 'briefing':
        h = `<div class="card center brief"><h2>Day ${core.day} · Floor ${core.floor + 1}</h2>
          <p class="big">Pay the loan shark <b>${money(core.quota)}</b> by closing time.</p>
          <p>Shared bank: <b>${money(core.bank)}</b> · Minimum bet: <b>${money(core.minBet)}</b> · Maximum: <b>${money(core.maxBet)}</b></p>
          <div class="games">${core.games.map((g) => `<span class="g"><i>${GAME_INFO[g].icon}</i>${GAME_INFO[g].name}<small>${GAME_INFO[g].shared ? 'shared' : 'solo'}</small></span>`).join('')}</div>
          <p class="count">Doors open in ${Math.ceil(left / 1000)}…</p></div>`;
        break;
      case 'payment': {
        const p = core.paid;
        h = p ? `<div class="card center pay ${p.ok ? 'good' : 'bad'}"><h2>${p.ok ? '✔ QUOTA PAID' : '✖ CANNOT PAY'}</h2>
          <p class="big">${p.ok ? `−${money(p.quota)}` : `Needed ${money(p.quota)}, had ${money(p.bank)}`}</p>
          <p>${p.ok ? `Bank after payment: <b>${money(p.bank)}</b> · +${CFG.tickets.perDay} Tickets` : 'The loan shark is cracking his knuckles.'}</p></div>` : '';
        break;
      }
      case 'shop': h = this.shopHtml(core, left, true); break;
      case 'vote': {
        const votes = Object.values(core.votes);
        h = `<div class="card center"><h2>Debt cleared. Bank: ${money(core.bank)}</h2><p class="big">Walk away… or flip ONE coin for double or nothing?</p>
          <div class="actions">${btn('vote', '🚪 Leave with the money', 'data-v="leave"', 'big' + (core.votes[this.cl.slot] === 'leave' ? ' on' : ''))}${btn('vote', '🪙 Flip the coin', 'data-v="flip"', 'big' + (core.votes[this.cl.slot] === 'flip' ? ' on' : ''))}</div>
          <p>Leave: <b>${votes.filter((v) => v === 'leave').length}</b> · Flip: <b>${votes.filter((v) => v === 'flip').length}</b> · majority needed to flip · ${Math.ceil(left / 1000)}s</p></div>`;
        break;
      }
      case 'flip': {
        const done = left < CFG.time.flip * 1000 * 0.35 || settings.reduced;
        h = `<div class="card center"><h2>Double or nothing</h2><div class="coin ${done ? (core.flip?.win ? 'heads' : 'tails') : 'spin'}">${done ? (core.flip?.win ? '👑' : '💀') : '🪙'}</div>
          <p class="big">${done ? (core.flip?.win ? 'HEADS! The bank doubles!' : 'TAILS. It is all gone.') : 'The coin is in the air…'}</p></div>`;
        break;
      }
      case 'end': h = this.endHtml(core); break;
      default: if (this.shopInfo) h = this.shopHtml(core, 0, false);
    }
    o.hidden = !h;
    setHtml(o, h);
  }

  private lobbyHtml(core: Core): string {
    const cl = this.cl;
    const me = cl.me();
    const rows = Array.from({ length: CFG.maxPlayers }, (_, i) => {
      const p = cl.players.find((q) => q.slot === i);
      if (!p) return '<li class="empty">Empty seat</li>';
      return `<li class="${p.slot === cl.slot ? 'me' : ''}"><canvas class="av" width="88" height="88" data-animal="${p.animal}" data-color="${p.color}"></canvas>
        <span class="nm">${esc(p.name)}${p.host ? ' <em class="hostb">★ HOST</em>' : ''}<small>${ANIMALS[p.animal]} · ${p.conn ? p.ping + ' ms' : 'offline'}</small></span>
        <span class="rd ${p.ready || p.host ? 'ok' : ''}">${p.host ? 'hosting' : p.ready ? '✔ ready' : 'not ready'}</span>
        ${this.opts.isHost && !p.host ? btn('kick', 'Kick', `data-v="${p.slot}"`, 'sm') : ''}</li>`;
    }).join('');
    return `<div class="card lobby"><div class="lobhead"><div><span class="lbl">Room code</span><div class="code" aria-label="Room code ${core.code.split('').join(' ')}">${esc(core.code)}</div></div>
      <div class="invite"><span class="lbl">Invite link</span><input readonly value="${esc(this.opts.inviteUrl)}" data-k="inv" aria-label="Invite link" onfocus="this.select()">
      ${btn('copy', Date.now() - this.copied < 2000 ? '✔ Copied' : 'Copy link')}</div></div>
      <div class="lobcols"><div><h3>Players ${cl.players.length}/${CFG.maxPlayers}</h3><ul class="players">${rows}</ul></div>
      <div><h3>You</h3><label class="field">Nickname <input maxlength="14" value="${esc(me?.name || '')}" data-in="name" data-k="name"></label>
        <div class="pick" role="group" aria-label="Colour">${COLORS.map((c, i) => `<button class="sw ${me?.color === i ? 'on' : ''}" style="--c:${c}" data-act="color" data-v="${i}" data-k="col${i}" aria-label="colour ${i + 1}" aria-pressed="${me?.color === i}">${me?.color === i ? '✔' : ''}</button>`).join('')}</div>
        <div class="pick" role="group" aria-label="Character">${ANIMALS.map((a, i) => `<button class="an ${me?.animal === i ? 'on' : ''}" data-act="animal" data-v="${i}" data-k="an${i}" aria-label="${a}" aria-pressed="${me?.animal === i}"><canvas class="av" width="64" height="64" data-animal="${i}" data-color="${me?.color ?? 0}"></canvas><small>${a}</small></button>`).join('')}</div>
        ${core.resume ? `<p class="bn warn">Saved run loaded: starts on <b>Day ${core.resume.day}</b> with <b>${money(core.resume.bank)}</b>.</p>` : ''}
        <div class="actions">${this.opts.isHost
    ? btn('start', core.resume ? `▶ Resume run (Day ${core.resume.day})` : cl.players.length === 1 ? '▶ Start solo run' : '▶ Start the run', '', 'big go')
    : btn('ready', me?.ready ? '✔ Ready (tap to undo)' : 'I am ready', '', 'big go' + (me?.ready ? ' on' : ''))}
          ${btn('exit', 'Leave')}</div>
        ${this.opts.isHost ? '<p class="hint">You are the host: your browser runs the game. Keep this tab open and visible, or everyone lags. If you close it, the room ends (the run is saved at the end of each day).</p>' : '<p class="hint">Waiting for the host to start.</p>'}
        <p class="hint">One bank, one debt, 12 days. Anyone can bet the shared money. Virtual money only - nothing here is real or for sale.</p></div></div></div>`;
  }

  private shopHtml(core: Core, left: number, live: boolean): string {
    const me = this.cl.me();
    const mine = (me?.items || []).map((it) => `<span class="chip">${ITEM_INFO[it.id].icon} ${ITEM_INFO[it.id].name}</span>`).join('') || '<i>none</i>';
    const cardOf = (id: keyof typeof ITEM_INFO, i: number, buyable: boolean): string => {
      const info = ITEM_INFO[id];
      return `<div class="shopitem"><span class="ic">${info.icon}</span><b>${info.name}</b><p>${info.desc}</p>
        ${buyable ? btn('buy', `Buy · 🎟 ${info.cost}`, `data-v="${i}" ${core.tickets >= info.cost && (me?.items.length ?? 0) < CFG.shop.maxCarry ? '' : 'disabled'}`, 'go') : `<small>🎟 ${info.cost}</small>`}</div>`;
    };
    if (!live) {
      return `<div class="card shop"><h2>🎟 Shop · ${core.tickets} Tickets</h2><p>The shop opens after today's payment. This is the full catalogue; four random items are offered each day. You carry at most ${CFG.shop.maxCarry}.</p>
        <div class="shopgrid">${ITEM_IDS.map((id, i) => cardOf(id, i, false)).join('')}</div><p>Your items: ${mine}</p><div class="actions">${btn('closeShop', 'Close (Esc)', '', 'big')}</div></div>`;
    }
    const ready = core.shopReady.includes(this.cl.slot);
    const conn = this.cl.players.filter((p) => p.conn);
    return `<div class="card shop"><h2>🎟 Shop · ${core.tickets} Tickets <small>${Math.ceil(left / 1000)}s</small></h2>
      <p>Tickets are shared. Each player carries at most ${CFG.shop.maxCarry} items. Your items: ${mine}</p>
      <div class="shopgrid">${core.shop.map((id, i) => (id ? cardOf(id, i, true) : '<div class="shopitem sold"><b>SOLD</b></div>')).join('')}</div>
      <div class="actions">${btn('shopReady', ready ? '✔ Ready - waiting for the others' : 'Done shopping', '', 'big go' + (ready ? ' on' : ''))}
      <span>Ready ${core.shopReady.length}/${conn.length} · next: Day ${core.day + 1}, quota ${money(CFG.quotas[core.day] + core.nextExtra)}</span></div></div>`;
  }

  private endHtml(core: Core): string {
    const e = core.end;
    if (!e) return '';
    const info = ENDINGS[e.ending];
    const rows = e.players.slice().sort((a, b) => b.net - a.net).map((p) => `<tr><td><canvas class="av" width="56" height="56" data-animal="${p.animal}" data-color="${p.color}"></canvas></td>
      <td><b>${esc(p.name)}</b><small>${esc(p.title)}</small></td><td>${p.bets} bets</td><td>${money(p.wagered)} wagered</td>
      <td class="${p.net >= 0 ? 'w' : 'l'}">${p.net >= 0 ? '✔ +' + money(p.net) : '✖ −' + money(-p.net)}</td></tr>`).join('');
    return `<div class="card end ${e.ending}"><div class="endicon">${info.icon}</div><h1>${info.title}</h1><p class="big">${info.text}</p>
      <p>${e.ending === 'ruined' ? `Fell on day ${e.day} of ${TOTAL_DAYS}.` : `Final bank: <b>${money(e.bank)}</b>`}</p>
      <div class="endstats">
        <div><span>Biggest win</span><b>${e.biggestWin ? `${money(e.biggestWin.amount)}` : '-'}</b><small>${e.biggestWin ? `${esc(e.biggestWin.name)} · ${GAME_INFO[e.biggestWin.game].name}` : 'nobody won anything'}</small></div>
        <div><span>Worst bet</span><b>${e.worstBet ? `−${money(e.worstBet.amount)}` : '-'}</b><small>${e.worstBet ? `${esc(e.worstBet.name)} · ${GAME_INFO[e.worstBet.game].name}` : 'nobody lost anything'}</small></div>
        <div><span>Favourite game</span><b>${e.favorite ? GAME_INFO[e.favorite].name : '-'}</b><small>most bets placed</small></div></div>
      <table class="endtable"><tbody>${rows}</tbody></table>
      <div class="actions">${this.opts.isHost ? btn('again', 'Back to the lobby', '', 'big go') : '<span>Waiting for the host…</span>'}${btn('exit', 'Leave room')}</div></div>`;
  }

  private drawAvatars(): void {
    this.el.querySelectorAll<HTMLCanvasElement>('canvas.av').forEach((cv) => {
      const key = cv.dataset.animal + ':' + cv.dataset.color;
      if (cv.dataset.done === key) return;
      cv.dataset.done = key;
      const c = cv.getContext('2d') as CanvasRenderingContext2D;
      c.clearRect(0, 0, cv.width, cv.height);
      drawAnimal(c, Number(cv.dataset.animal), COLORS[Number(cv.dataset.color)], cv.width / 2, cv.height * 0.6, cv.width * 0.3);
    });
  }
}

function btn(act: string, label: string, attrs = '', cls = ''): string {
  return `<button class="b ${cls}" data-act="${act}" data-k="${act}${(/data-v="([^"]*)"/.exec(attrs) || ['', ''])[1]}" ${attrs}>${label}</button>`;
}
