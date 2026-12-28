// 8-client end-to-end test: one host + 7 guests, each in its OWN browser
// context (separate storage, separate WebRTC stack), talking real PeerJS/WebRTC
// through a PeerJS server on this machine.
//
//   npm run e2e
//
// Needs Google Chrome or Microsoft Edge installed (no browser download).
// Set E2E_CHANNEL=msedge to use Edge, E2E_HEADED=1 to watch.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const PEER_PORT = 9000;
const WEB_PORT = 5199;
const BASE = `http://127.0.0.1:${WEB_PORT}/`;
const GAMES = 'roulette,slots,mines,crash,blackjack,wheel';
const kids = [];
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  try { await fetch(url); return true; } catch { return false; }
}
async function ensure(name, url, args) {
  if (await up(url)) { console.log(`[e2e] ${name} already running`); return; }
  const p = spawn(process.execPath, args, { stdio: 'ignore' });
  kids.push(p);
  for (let i = 0; i < 80; i++) { if (await up(url)) return; await sleep(250); }
  throw new Error(name + ' did not start');
}
async function until(fn, ms = 15000, step = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}
const state = (page) => page.evaluate(() => {
  const c = window.__hobi?.client;
  return c && c.core ? { phase: c.core.phase, bank: c.core.bank, stakes: c.core.stakes, day: c.core.day, players: c.players.length, slot: c.slot, status: c.status } : null;
});

async function main() {
  mkdirSync('e2e/out', { recursive: true });
  await ensure('peer server', `http://127.0.0.1:${PEER_PORT}/`, ['node_modules/peer/dist/bin/peerjs.js', '--port', String(PEER_PORT), '--path', '/']);
  await ensure('vite', BASE, ['node_modules/vite/bin/vite.js', '--mode', 'e2e', '--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1']);

  const browser = await chromium.launch({
    channel: process.env.E2E_CHANNEL || 'chrome',
    headless: !process.env.E2E_HEADED,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const errors = [];
  const open = async (label) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${label}: ${m.text()}`); });
    return { ctx, page, label };
  };

  // ---- host creates the room
  const host = await open('host');
  await host.page.goto(BASE + '?games=' + GAMES);
  await host.page.fill('#nm', 'Hosty');
  await host.page.click('#create');
  await host.page.waitForSelector('.code', { timeout: 20000 });
  const code = (await host.page.textContent('.code')).trim();
  check('host creates a room with a 5-character code', /^[A-Z2-9]{5}$/.test(code), code);

  // ---- 7 guests join through the invite link, each in its own context
  const guests = [];
  for (let i = 1; i <= 7; i++) guests.push(await open('guest' + i));
  await Promise.all(guests.map(async (g, i) => {
    await g.page.goto(BASE + '#/r/' + code);
    await g.page.fill('#nm', 'Guest' + (i + 1));
    await g.page.click('#join');
    await g.page.waitForSelector('.code', { timeout: 30000 });
  }));
  const all = [host, ...guests];
  const eight = await until(async () => (await Promise.all(all.map((c) => state(c.page)))).every((s) => s && s.players === 8));
  check('8 clients in 8 browser contexts all see 8 players', !!eight);
  const slots = (await Promise.all(all.map((c) => state(c.page)))).map((s) => s.slot);
  check('every client has its own slot', new Set(slots).size === 8, slots.join(','));
  await host.page.screenshot({ path: 'e2e/out/01-lobby.png' });

  // ---- a 9th player is rejected with a clear message
  const ninth = await open('ninth');
  await ninth.page.goto(BASE + '#/r/' + code);
  await ninth.page.fill('#nm', 'Niner');
  await ninth.page.click('#join');
  const fullText = await until(async () => {
    const t = await ninth.page.textContent('body');
    return /full/i.test(t) ? t : null;
  }, 20000);
  check('9th player is rejected: room is full', !!fullText);
  await ninth.page.screenshot({ path: 'e2e/out/02-room-full.png' });
  await ninth.ctx.close();

  // ---- ready + start
  for (const g of guests) await g.page.click('[data-act=ready]');
  const ready = await until(() => host.page.evaluate(() => window.__hobi.client.players.filter((p) => p.ready).length === 7));
  check('host sees all 7 guests ready', !!ready);
  check('a guest cannot start the run', (await guests[0].page.evaluate(() => window.__hobi.client.act('start'))).ok === false);
  await host.page.click('[data-act=start]');
  const casino = await until(async () => (await Promise.all(all.map((c) => state(c.page)))).every((s) => s.phase === 'casino'), 20000);
  check('all 8 clients reach the casino phase', !!casino);

  // ---- positions are relayed and interpolated
  await guests[0].page.evaluate(() => window.__hobi.client.sendPos(300, 340));
  const seen = await until(() => guests[1].page.evaluate((slot) => {
    const m = window.__hobi.client.movers.get(slot);
    return !!m && Math.abs(m.tx - 300) < 2 && Math.abs(m.ty - 340) < 2;
  }, slots[1]), 5000);
  check('a guest sees another guest move', !!seen);

  // ---- 8 simultaneous maximum bets on roulette (station 0)
  const joinAll = await Promise.all(all.map((c) => c.page.evaluate(async () => {
    const c = window.__hobi.client;
    c.sendPos(280, 330);
    await new Promise((r) => setTimeout(r, 250));
    return (await c.act('join', { i: 0 })).ok;
  })));
  check('all 8 sit at the same roulette table', joinAll.every(Boolean));
  await host.page.screenshot({ path: 'e2e/out/03-roulette.png' });
  const bets = await Promise.all(all.map((c, i) => c.page.evaluate((key) => window.__hobi.client.game('bet', { amt: 500, key }), i % 2 ? 'red' : 'black')));
  const accepted = bets.filter((b) => b.ok).length;
  const hs = await state(host.page);
  check('simultaneous max bets: exactly one $500 bet fits, the rest are refused', accepted === 1 && hs.bank === 500 && hs.stakes === 500, `accepted ${accepted}, bank ${hs.bank}, stakes ${hs.stakes}`);
  const small = await Promise.all(all.map((c, i) => c.page.evaluate((key) => window.__hobi.client.game('bet', { amt: 10, key }), 'n' + i)));
  const h2 = await state(host.page);
  check('8 simultaneous $10 bets are all accepted and deducted once each', small.every((b) => b.ok) && h2.bank === 420 && h2.stakes === 580, `bank ${h2.bank}, stakes ${h2.stakes}`);

  // ---- duplicate delivery of the same action id
  await guests[2].page.evaluate(() => {
    const msg = { t: 'act', id: 'dupdupdup12345', k: 'game', a: 'bet', amt: 10, key: 'd1' };
    for (let i = 0; i < 4; i++) window.__hobi.client.raw(msg);
  });
  await sleep(700);
  const h3 = await state(host.page);
  check('a message delivered 4 times is applied once', h3.bank === 410 && h3.stakes === 590, `bank ${h3.bank}, stakes ${h3.stakes}`);

  // ---- everyone confirms -> early start -> same result everywhere
  await Promise.all(all.map((c) => c.page.evaluate(() => window.__hobi.client.game('confirm'))));
  const spun = await until(async () => (await Promise.all(all.map((c) => c.page.evaluate(() => window.__hobi.client.stations[0])))).every((s) => s.ph === 'run' || s.ph === 'res'), 5000);
  const resNumbers = (await Promise.all(all.map((c) => c.page.evaluate(() => window.__hobi.client.stations[0].res))));
  check('round starts early when everyone confirms, and all 8 animate the same host result', !!spun && new Set(resNumbers).size === 1, 'number ' + resNumbers[0]);
  await sleep(2500);
  await guests[3].page.screenshot({ path: 'e2e/out/04-roulette-spin-guest.png' });
  const settled = await until(async () => { const s = await state(host.page); return s.stakes === 0 ? s : null; }, 12000);
  const banks = (await Promise.all(all.map((c) => state(c.page)))).map((s) => s.bank);
  check('after the spin all 8 clients agree on the bank and no stake is left', !!settled && new Set(banks).size === 1, 'bank ' + banks[0]);

  // ---- disconnection during a bet + rejoin with the same identity
  const g6 = guests[5];
  const before = await g6.page.evaluate(async () => {
    const c = window.__hobi.client;
    await c.act('leave');
    c.sendPos(1320, 330);
    await new Promise((r) => setTimeout(r, 300));
    await c.act('join', { i: 2 });
    const r = await c.game('start', { amt: 10, mines: 3 });
    return { ok: r.ok, slot: c.slot, pid: c.pid };
  });
  const staked = await until(async () => (await state(host.page)).stakes === 10, 4000);
  await g6.page.reload(); // the tab dies mid-bet; sessionStorage keeps the identity
  const offline = await until(() => host.page.evaluate((slot) => window.__hobi.client.player(slot)?.conn === false, before.slot), 20000);
  const refunded = await until(async () => (await state(host.page)).stakes === 0, 5000);
  check('guest drops during a Mines bet: host marks it offline and the bet resolves by the safe default (refund)', before.ok && !!staked && !!offline && !!refunded);
  await g6.page.fill('#nm', 'Guest6');
  await g6.page.click('#join');
  const back = await until(() => g6.page.evaluate(() => { const c = window.__hobi?.client; return c && c.core ? { slot: c.slot, pid: c.pid, phase: c.core.phase } : null; }), 30000);
  check('the guest rejoins within 60 s with the same identity and gets the same seat', !!back && back.slot === before.slot && back.pid === before.pid && back.phase === 'casino', JSON.stringify(back));
  const count = await until(async () => (await state(host.page)).players === 8, 5000);
  check('still 8 players after the rejoin (no duplicate seat)', !!count);

  // ---- a shared game with everyone: crash, cash-outs in arrival order
  const crashJoin = await Promise.all(all.map((c) => c.page.evaluate(async () => {
    const c = window.__hobi.client;
    await c.act('leave');
    c.sendPos(280, 670);
    await new Promise((r) => setTimeout(r, 300));
    return (await c.act('join', { i: 3 })).ok;
  })));
  // Everyone is seated first; only then do they bet and confirm (otherwise the first confirm starts the round alone).
  const crashBets = await Promise.all(all.map((c) => c.page.evaluate(async () => (await window.__hobi.client.game('bet', { amt: 10, auto: 1.2 })).ok)));
  crashJoin.push(...crashBets);
  await Promise.all(all.map((c) => c.page.evaluate(() => window.__hobi.client.game('confirm'))));
  const flown = await until(() => host.page.evaluate(() => window.__hobi.client.stations[3].ph === 'res'), 45000);
  const leaked = await host.page.evaluate(() => window.__hobi.client.stations[3].point > 0);
  const banks2 = (await Promise.all(all.map((c) => state(c.page)))).map((s) => s.bank);
  check('8 players ride the same Crash round and end with the same bank', crashJoin.every(Boolean) && !!flown && leaked && new Set(banks2).size === 1, 'bank ' + banks2[0]);
  await host.page.screenshot({ path: 'e2e/out/05-crash.png' });

  // ---- host exit
  await host.page.close({ runBeforeUnload: true });
  await host.ctx.close();
  const gone = await until(async () => {
    const texts = await Promise.all(guests.map((g) => g.page.evaluate(() => ({ status: window.__hobi.client.status, reason: window.__hobi.client.closeReason, body: document.body.innerText }))));
    return texts.every((t) => t.status === 'closed' || t.status === 'reconnecting') ? texts : null;
  }, 25000);
  const clear = gone && gone.every((t) => /host left|trying to rejoin/i.test(t.body));
  check('host exit: every guest gets a clear message', !!clear, gone ? [...new Set(gone.map((t) => t.status + ':' + t.reason))].join(' | ') : 'no reaction');
  await guests[0].page.screenshot({ path: 'e2e/out/06-host-left.png' });

  check('no page errors or console errors in any client', errors.length === 0, errors.slice(0, 5).join(' || '));
  await browser.close();
}

main().catch((e) => { console.error(e); failed++; }).finally(() => {
  for (const k of kids) { try { k.kill(); } catch { /* gone */ } }
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
});
