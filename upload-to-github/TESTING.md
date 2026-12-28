# What was tested, and what was not

Last full run: 28 December 2026, Windows 11, Node 22.24, Chrome (headless, through `playwright-core`).

## How to run the tests

| Command | What it runs | Time |
|---|---|---|
| `npm test` | All unit tests, including the 1,000,000-round simulations | about 35 s |
| `npm run test:fast` | The same without the simulations | about 10 s |
| `npm run balance` | Simulated teams (see [BALANCE.md](BALANCE.md)) | a few minutes |
| `npm run e2e` | 8 real browser contexts against a local PeerJS server (needs Chrome installed) | about 1 minute |
| `npm run typecheck` | TypeScript check | seconds |

## Results

**Unit tests: 286 passed, 0 failed** (6 files).

| File | Tests | Covers |
|---|---|---|
| `tests/logic.test.ts` | 67 | Every payout and edge case of the 12 games, bet limits, floors, loan |
| `tests/probability.test.ts` | 24 | Exact probabilities, and at least 1,000,000 simulated rounds per game compared with them |
| `tests/rng.test.ts` | 15 | `crypto.getRandomValues` with rejection sampling, shuffles, no `Math.random` in results |
| `tests/engine.test.ts` | 71 | Phases, quotas, payment, shop, items, tickets, loan, vote and coin flip, endings, save and resume, message validation |
| `tests/games-host.test.ts` | 88 | Each station on the host: betting windows, early start, safe defaults for unattended bets, hidden information never in the public state |
| `tests/network.test.ts` | 21 | 8 clients, 9th rejected, kick, simultaneous bets, duplicate messages, drop during a bet, rejoin within 60 s, slot freed after 60 s, host exit, save and resume in a new room |

Return to player, exact against simulated (all within 5 standard errors): slots 95.9%, plinko 97.8% low / 96.6% high, keno 97.0%, roulette 97.3%, money wheel 96%, crash 97%, higher or lower 98% per guess, mines and tower at most 97%. Blackjack with a simple "hit below 17" strategy returns 94.5%; there is no exact reference for it, and double and split are not simulated.

**8-client browser test: 20 of 20 checks passed.** Eight separate browser contexts over real WebRTC data channels (local PeerJS server): room code, 8 players with unique seats, 9th player rejected, ready and start, guest cannot start, positions relayed, simultaneous max bets (exactly one accepted), 8 simultaneous small bets (each deducted once), a message delivered 4 times (applied once), early start and the same result on all 8, bank agreement, drop during a Mines bet (refund), rejoin with the same identity and seat, a shared Crash round, host exit (clear message on every guest), no page or console errors.

**Production build**: `npm run build` with `VITE_BASE=/house-of-bad-ideas/` succeeds; asset paths carry the sub-path.

**By hand in Chrome (desktop size)**: home, lobby, briefing, map, all 12 game panels, shop, vote, coin flip, end screen. No console errors.

## Bugs the tests found (all fixed)

- Malformed roulette bet keys could pay 36x.
- The public Crash state carried the explosion time during the flight, which revealed the crash point.
- A guest presenting the host's identity could take the host seat.
- A damaged save file crashed the host.
- A re-sent action after a reconnect got no answer (it is still applied only once, and now the first answer is repeated).
- A link that opened and closed at once caused an immediate reconnect loop.
- A client that never got an answer stayed "connecting" forever.

## What could NOT be tested here

- **The public PeerJS cloud and the real internet.** All network tests ran on one machine. Different homes, mobile networks, strict NAT and firewalls are untested.
- **TURN.** No TURN server was available. The configuration path exists and is documented, but no relayed connection was made.
- **Firefox, Safari and Edge.** Only Chrome was installed. The code uses only standard APIs, but it was not run in those browsers.
- **Phones and tablets.** The touch joystick and buttons were not tried on a real device or in touch emulation.
- **GitHub Pages and the Actions workflow.** Git is not installed on this machine, so nothing was pushed and the workflow never ran. Only the build with a sub-path was checked locally.
- **A full 60-minute run with 8 people.** Phases were skipped forward by hand or by an injected clock in tests.
- **A host tab in the background** (browser timer throttling), and real latency or packet reordering.
- **Sound** was not listened to, and reduced-motion, colour-blind symbols and keyboard-only play were not checked beyond the code being in place.
- **Resume in the browser UI.** Save and resume are covered by unit and network tests, not clicked through.

## Known limits and choices

- Results of shared rounds (roulette number, wheel segment, keno draw, baccarat cards, duck winner) are sent to all clients when betting closes, so they can animate. A modified client could see them a few seconds early but cannot bet on them. Hidden information that a player can still act on (blackjack hole card, mine positions, tower traps, crash point, next higher-or-lower card) is never sent before it is revealed.
- The host is trusted: it is a friend's browser and could be modified. There is no server to prevent that.
- A player can join a run that has already started. A disconnected player's seat counts toward the 8 for up to 60 s.
- If a player is kicked while holding a bet in a shared round and a new player takes that seat before the round ends, the new player gets the statistics of that bet.
- On the last day the loan surcharge is added to that day's quota, since there is no tomorrow.
- Blackjack: split aces can be hit; double after split is allowed. An automatic Crash cash-out exactly at the crash point is paid.
- Mines multipliers are not capped (10 mines, 15 safe tiles pays over 3,000,000x), limited in practice by the bank.
