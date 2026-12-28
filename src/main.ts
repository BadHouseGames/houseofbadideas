import './client/style.css';
import { CFG, GAME_IDS, type GameId } from './config';
import { NET } from './netconfig';
import { GameClient, newPid, type Profile } from './net/client';
import { PeerTransport } from './net/peerTransport';
import { HostSession, normalizeCode } from './net/session';
import type { Transport } from './net/transport';
import type { SavedRun } from './shared/protocol';
import { cryptoRng } from './shared/rng';
import { unlockAudio, sfx } from './client/audio';
import { esc, money, saveSettings, store } from './client/dom';
import { RoomUI } from './client/room';

const app = document.getElementById('app') as HTMLElement;
const transport: Transport = new PeerTransport();
const SAVE_KEY = 'hobi.save';

function loadProfile(): Profile {
  const p = store('hobi.profile') || {};
  const r = cryptoRng();
  return {
    name: typeof p.name === 'string' && p.name.trim() ? p.name.slice(0, 14) : 'Player' + (10 + r.int(90)),
    color: Number.isInteger(p.color) && p.color >= 0 && p.color < 8 ? p.color : r.int(8),
    animal: Number.isInteger(p.animal) && p.animal >= 0 && p.animal < 8 ? p.animal : r.int(8),
  };
}
/** Identity for rejoining. Per tab, so two tabs in one browser are two players. */
function getPid(): string {
  try {
    let pid = sessionStorage.getItem('hobi.pid');
    if (!pid) { pid = newPid(); sessionStorage.setItem('hobi.pid', pid); }
    return pid;
  } catch { return newPid(); }
}
function codeFromHash(): string {
  const m = /#\/r\/([A-Za-z0-9]+)/.exec(location.hash);
  return m ? normalizeCode(m[1]) : '';
}
function inviteUrl(code: string): string {
  return location.origin + location.pathname + '#/r/' + code;
}

/** Dev server only (never in a production build): ?games=a,b,c,d,e,f pins the floor's games for testing. */
function devGames(): GameId[] | undefined {
  if (!import.meta.env.DEV) return undefined;
  const g = (new URLSearchParams(location.search).get('games') || '').split(',').filter((x): x is GameId => (GAME_IDS as string[]).includes(x));
  return g.length === CFG.gamesPerFloor ? g : undefined;
}

let room: RoomUI | null = null;
let session: HostSession | null = null;
let client: GameClient | null = null;
let hostNotice = '';
let busy = false;

function leave(): void {
  room?.destroy();
  room = null;
  client?.close();
  client = null;
  session?.close();
  session = null;
  history.replaceState(null, '', location.pathname + location.search);
  home('');
}

function home(error: string, info = ''): void {
  const profile = loadProfile();
  const save = store(SAVE_KEY) as SavedRun | null;
  const code = codeFromHash();
  app.innerHTML = `<main class="home"><div class="logo" aria-hidden="true">🎰</div>
    <h1>House of <span>Bad Ideas</span></h1>
    <p class="tag">One bank. One debt. Up to 8 friends with access to both.</p>
    ${error ? `<div class="bn bad" role="alert">${esc(error)}</div>` : ''}${info ? `<div class="bn warn">${esc(info)}</div>` : ''}
    <div class="card homecard">
      <label class="field">Your nickname <input id="nm" maxlength="14" value="${esc(profile.name)}" autocomplete="nickname"></label>
      <div class="homecols">
        <section><h2>Host a room</h2><p>Your browser runs the game for everyone. Solo play works too.</p>
          <button class="b big go" id="create">Create room</button>
          ${save && save.v === 1 ? `<button class="b" id="resume">Resume saved run · Day ${save.day} · ${money(save.bank)}</button>` : ''}</section>
        <section><h2>Join a room</h2><label class="field">Room code <input id="code" maxlength="${NET.codeLength}" value="${esc(code)}" placeholder="ABCDE" autocapitalize="characters" autocomplete="off" spellcheck="false"></label>
          <button class="b big go" id="join">Join</button></section>
      </div>
      <p id="busy" class="hint" role="status"></p>
    </div>
    <p class="hint">A co-op casino run: ${CFG.floors} floors, ${CFG.floors * CFG.daysPerFloor} days, a $${CFG.startBank.toLocaleString('en-US')} shared bank and a loan shark. Play money only - no payments, no prizes, no ads.</p></main>`;
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const nm = $<HTMLInputElement>('nm');
  const setBusy = (t: string): void => { busy = !!t; $('busy').textContent = t; app.querySelectorAll('button').forEach((b) => { (b as HTMLButtonElement).disabled = busy; }); };
  const prof = (): Profile => {
    const p = { ...profile, name: nm.value.trim().slice(0, 14) || profile.name };
    store('hobi.profile', p);
    return p;
  };
  const start = async (resume: SavedRun | null): Promise<void> => {
    if (busy) return;
    setBusy('Opening a room…');
    try {
      hostNotice = '';
      session = await HostSession.open(transport, {
        resume,
        forceGames: devGames(),
        save: (run) => store(SAVE_KEY, run),
        onNotice: (t) => { hostNotice = t; setTimeout(() => { if (hostNotice === t) hostNotice = ''; }, 12000); },
      });
      client = new GameClient(session.joinLocal, prof(), getPid());
      await client.connect();
      enter(true, session.code);
    } catch (e: any) {
      session?.close();
      session = null;
      home(e?.message || 'Could not create the room.');
    }
  };
  $('create').onclick = () => void start(null);
  const res = document.getElementById('resume');
  if (res) res.onclick = () => void start(save);
  const join = async (): Promise<void> => {
    if (busy) return;
    const c = normalizeCode($<HTMLInputElement>('code').value);
    if (c.length !== NET.codeLength) { home(`A room code has ${NET.codeLength} letters or digits.`); return; }
    setBusy('Connecting to room ' + c + '…');
    try {
      client = new GameClient((h) => transport.join(c, h), prof(), getPid());
      await client.connect();
      enter(false, c);
    } catch (e: any) {
      client = null;
      home(e?.message || 'Could not join the room.');
    }
  };
  $('join').onclick = () => void join();
  $<HTMLInputElement>('code').onkeydown = (e) => { if (e.key === 'Enter') void join(); };
  if (code) $<HTMLInputElement>('code').focus();
}

function enter(isHost: boolean, code: string): void {
  history.replaceState(null, '', location.pathname + location.search + '#/r/' + code);
  sfx.phase();
  room = new RoomUI(app, client as GameClient, { isHost, inviteUrl: inviteUrl(code), onExit: leave, notice: () => (isHost ? hostNotice : '') });
  (window as any).__hobi = { client, session };
}

// The host leaving ends the room: tell the guests, and warn before closing mid-run.
window.addEventListener('pagehide', () => { session?.close(); });
window.addEventListener('beforeunload', (e) => {
  const ph = session?.engine.core.phase;
  if (session && ph && ph !== 'lobby' && ph !== 'end') { e.preventDefault(); e.returnValue = ''; }
});

saveSettings();
unlockAudio();
home('');
