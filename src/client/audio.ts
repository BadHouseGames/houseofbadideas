// Every sound is synthesised with Web Audio - there are no audio files.

import { settings } from './dom';
import { seededVisual } from '../shared/rng';

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

function ac(): AudioContext | null {
  if (settings.muted) return null;
  try {
    if (!ctx) {
      const C = window.AudioContext || (window as any).webkitAudioContext;
      if (!C) return null;
      ctx = new C();
      master = ctx.createGain();
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') void ctx.resume();
    (master as GainNode).gain.value = settings.volume * 0.5;
    return ctx;
  } catch { return null; }
}
/** Browsers only allow audio after a user gesture. */
export function unlockAudio(): void {
  const go = (): void => { ac(); };
  window.addEventListener('pointerdown', go, { once: true });
  window.addEventListener('keydown', go, { once: true });
}

function tone(freq: number, dur: number, type: OscillatorType = 'square', when = 0, gain = 0.25, slide = 0): void {
  const a = ac();
  if (!a || !master) return;
  const t = a.currentTime + when;
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(master);
  o.start(t);
  o.stop(t + dur + 0.02);
}
function noise(dur: number, when = 0, gain = 0.3): void {
  const a = ac();
  if (!a || !master) return;
  const n = Math.floor(a.sampleRate * dur);
  const buf = a.createBuffer(1, n, a.sampleRate);
  const d = buf.getChannelData(0);
  const rnd = seededVisual(n); // sound texture only - not a game result
  for (let i = 0; i < n; i++) d[i] = (rnd() * 2 - 1) * (1 - i / n);
  const s = a.createBufferSource();
  s.buffer = buf;
  const g = a.createGain();
  g.gain.value = gain;
  s.connect(g).connect(master);
  s.start(a.currentTime + when);
}

export const sfx = {
  click: () => tone(660, 0.05, 'square', 0, 0.12),
  bet: () => { tone(520, 0.06, 'triangle'); tone(780, 0.08, 'triangle', 0.05); },
  deny: () => tone(160, 0.18, 'sawtooth', 0, 0.2, -60),
  tick: () => tone(1200, 0.02, 'square', 0, 0.06),
  win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.14, 'square', i * 0.08, 0.2)),
  bigWin: () => [523, 659, 784, 1047, 1319, 1568].forEach((f, i) => { tone(f, 0.2, 'square', i * 0.09, 0.22); tone(f / 2, 0.2, 'triangle', i * 0.09, 0.2); }),
  lose: () => { tone(330, 0.18, 'sawtooth', 0, 0.2, -120); tone(196, 0.3, 'sawtooth', 0.16, 0.2, -90); },
  coin: () => { tone(988, 0.07, 'square', 0, 0.15); tone(1319, 0.2, 'square', 0.07, 0.15); },
  boom: () => { noise(0.6, 0, 0.5); tone(90, 0.5, 'sawtooth', 0, 0.3, -50); },
  alarm: () => { for (let i = 0; i < 6; i++) tone(i % 2 ? 620 : 880, 0.24, 'sawtooth', i * 0.25, 0.25); },
  mega: () => { tone(392, 0.12, 'square'); tone(523, 0.12, 'square', 0.12); tone(784, 0.3, 'square', 0.24); },
  pop: () => tone(880, 0.08, 'sine', 0, 0.2, 400),
  phase: () => { tone(440, 0.12, 'triangle'); tone(660, 0.2, 'triangle', 0.12); },
  quack: () => { tone(420, 0.09, 'sawtooth', 0, 0.2, -120); tone(380, 0.12, 'sawtooth', 0.1, 0.2, -140); },
};
