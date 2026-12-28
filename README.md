# House of Bad Ideas

A co-op casino game for 1-8 friends in the browser. Everyone shares **one bank** and **one debt**. Each day the team has 5 minutes to win enough to pay the loan shark. Anyone can bet the shared money, so one reckless friend can ruin everyone.

**Virtual money only.** No payments, no prizes, no crypto, no ads. All names, characters, art, text and sounds are original (the art is drawn with Canvas, the sounds are synthesised with Web Audio).

- 12 days on 4 floors, 12 games (6 per floor), 10 items, 3 endings
- No server of your own: one player's browser is the host, the others connect to it directly (WebRTC via PeerJS)
- Static site: hosts for free on GitHub Pages

---

## 1. Try it on your computer

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
npm run dev
```

Open the address it prints (usually http://127.0.0.1:5173). Click **Create room**. To test multiplayer on one machine, open the invite link in a second tab: every tab is a separate player.

| Command | What it does |
|---|---|
| `npm run dev` | Start the game locally |
| `npm test` | All unit, probability (1,000,000+ rounds per game) and network tests |
| `npm run test:fast` | The same without the long probability simulations |
| `npm run balance` | Simulate teams of 1, 4 and 8 and print completion rates |
| `npm run e2e` | 8 real browser clients in separate contexts (needs Chrome or Edge installed) |
| `npm run build` | Type-check and build the static site into `dist/` |

## 2. Publish it on GitHub Pages (free)

1. Create a GitHub account and a **new repository** (public). Do not add any files in the wizard.
2. Upload this folder to it. With Git installed:
   ```bash
   git init
   git add .
   git commit -m "House of Bad Ideas"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
   git push -u origin main
   ```
   (No Git? On the repository page use **Add file → Upload files** and drag everything in except `node_modules` and `dist`. The hidden `.github` folder must be included: it contains the workflow.)
3. In the repository open **Settings → Pages** and set **Source** to **GitHub Actions**.
4. Open the **Actions** tab. The workflow "Test and deploy to GitHub Pages" runs the tests, builds the site and publishes it. When it turns green, your game is live at
   `https://YOUR-NAME.github.io/YOUR-REPO/`

Every later push to `main` republishes automatically. The workflow sets the Vite `base` path to `/YOUR-REPO/` by itself, so you do not need to edit anything when you rename the repository.

## 3. Invite friends

1. Open your game address and click **Create room**. You are now the **host**.
2. You get a **5-character room code** and an **invite link**. Send either to your friends (up to 7 of them).
3. Friends open the link (or type the code under **Join a room**), pick a nickname, colour and animal, and press **I am ready**.
4. The host presses **Start the run**. Solo play works too.

Things the host must know:

- **Your browser runs the game for everyone.** Keep that tab open and visible. Browsers slow down hidden tabs; the game stays correct (all timers use clock timestamps) but everyone will see stutter, and the guests get a warning.
- **If the host closes the tab, the room ends.** The run is saved on the host's device at the end of every paid day. The host can then press **Resume saved run** on the start page to open a *new* room (new code) and continue from the next day.
- A guest who loses the connection has **60 seconds** to come back and keeps the same seat and items. Reloading the tab and joining again counts as the same player. Whatever they left on a table is resolved safely (blackjack stands, crash cashes out, Mines/Tower/Higher-or-Lower cash out or refund).
- The host can **kick** players in the lobby. A 9th player gets a "room is full" message.

### Controls

Move with **WASD** or the **arrow keys**, press **E** next to a table or the shop, **Esc** to leave a table. On phones and tablets: joystick on the left, **E** button on the right. Everything else is ordinary buttons, so Tab / Enter / Space work too. The ⚙ button has volume, mute and a **reduced motion** switch.

## 4. Connection problems

How it connects: both browsers first talk to a small public "matchmaking" server (PeerJS) just to find each other, then try to open a **direct** link between them. STUN servers help them discover their public address.

| Symptom | Likely cause | Fix |
|---|---|---|
| "Room not found" | Wrong code, or the host closed the room | Check the 5 characters. Ask the host for a fresh link. |
| "Could not reach the matchmaking server" | The public PeerJS server is down or blocked by your network | Wait and retry, try another network, or run your own PeerJS server (below). |
| "Timed out … direct connection could not be made" | A strict firewall or mobile carrier blocks direct links (common on company, school and some 4G/5G networks) | Try another network or a phone hotspot. The permanent fix is a **TURN server** (below). |
| Works for some friends, not for one | That one friend's network blocks direct links | Same: other network or TURN. |
| Everyone lags at once | The host's tab is in the background or the host's device is busy | Host: bring the tab to the front, close heavy apps. |
| "Lost contact with the matchmaking server" (host) | Short outage of the PeerJS server | Nothing to do: players already in the room stay connected. New players can join once it reconnects. |
| Kicked out as "joined from another tab" | The same tab identity joined twice | Use one tab per player. |
| No sound | Browsers block audio until you click or press a key; or the ⚙ mute is on | Click once in the page, check ⚙. |

Supported browsers: current Chrome, Edge, Firefox and Safari, desktop and mobile. Brave and some privacy extensions block WebRTC: allow it for the site.

### Add a TURN server

A TURN server relays the game traffic when a direct link is impossible. It is the only reliable fix for strict networks. You need an account with a TURN provider (several have free tiers) or your own [coturn](https://github.com/coturn/coturn) server.

All network settings are in **one file**: [`src/netconfig.ts`](src/netconfig.ts). TURN is read from three build variables, so you do not have to edit code:

| Variable | Example |
|---|---|
| `VITE_TURN_URLS` | `turn:turn.example.com:3478,turns:turn.example.com:5349` |
| `VITE_TURN_USERNAME` | the username your provider gives you |
| `VITE_TURN_CREDENTIAL` | the credential your provider gives you |

- **On GitHub Pages:** repository **Settings → Secrets and variables → Actions → Variables → New repository variable**. Add the three variables, then re-run the workflow (Actions → the workflow → **Run workflow**).
- **Locally:** create a file named `.env.local` (it is git-ignored) with the three lines, e.g. `VITE_TURN_URLS=turn:turn.example.com:3478`.

> **Security warning - read this.** This is a static website. Everything in it, including these variables, ends up in JavaScript that any visitor can read. **Never use a permanent TURN password** here and never commit one to the repository. Use **short-lived credentials** (most providers can generate ones that expire after hours or days, and coturn supports them with `use-auth-secret`) and rotate them, or anyone can use your TURN quota. If your provider only offers a permanent password, put a tiny credential endpoint in front of it instead of shipping the password.

### Use your own matchmaking (PeerJS) server

The default is the free public PeerJS cloud (`0.peerjs.com`), which has no uptime guarantee. To use your own [PeerServer](https://github.com/peers/peerjs-server), set `VITE_PEER_HOST`, `VITE_PEER_PORT`, `VITE_PEER_PATH` and `VITE_PEER_SECURE` the same way as the TURN variables. `npm run e2e` does exactly this with a server on your own machine (see `.env.e2e`).

## 5. How it is built

```
src/config.ts          every balance number: payouts, timers, quotas, prices
src/netconfig.ts       PeerJS server, STUN, TURN
src/shared/logic.ts    pure rules and payout maths of the 12 games
src/shared/rng.ts      crypto.getRandomValues + rejection sampling
src/shared/protocol.ts message format (documented at the top), shared types
src/host/engine.ts     the authoritative host: bank, phases, validation, items
src/host/stations.ts   host side of each game, including all hidden state
src/net/transport.ts   the Transport interface + an in-memory implementation
src/net/peerTransport.ts  PeerJS implementation of Transport
src/net/session.ts     host: Transport + engine + tick loop
src/net/client.ts      every player: state mirror, actions, ping, rejoin
src/client/*           canvas map, HUD, the 12 game panels, sound, styles
sim/balance.ts         simulated teams for balance tuning
tests/                 unit, probability, engine and network tests
e2e/run.mjs            8-client browser test
```

Rules the code follows:

- **The host decides everything**: bank, timers, bets, random results, items, payouts. Guests only send intentions ("place bet", "cash out"), and the host validates type, amount, phase, player and balance on every message.
- **Bets are processed one at a time** and the stake leaves the bank the moment a bet is accepted, so the bank can never go below zero or be spent twice. A bet can be settled only once.
- **Every action has a unique id**; the host ignores duplicates, so the client can safely re-send after a hiccup.
- **Results come from `crypto.getRandomValues` with rejection sampling**, never `Math.random`. The host decides the result first; clients only animate it.
- **Hidden information stays on the host** until it is revealed: dealer hole card, mine positions, tower traps, crash point, the pre-picked duck winner.
- Positions are sent 10 times a second and interpolated; game events are sent immediately; a full snapshot goes out every 5 seconds.

**Swapping the network:** the game only knows the `Transport` interface in `src/net/transport.ts` (`host(code, handlers)` and `join(code, handlers)`). To use Firebase or WebSockets, write one class with those two methods and pass it in `src/main.ts` instead of `PeerTransport`.

**Trust model:** the host's browser is trusted. A host who edits the code can cheat; guests cannot, because they never decide anything. That is the right trade for a game among friends with play money.

## 6. Balance

Quotas were tuned by simulation so that an average team finishes a run 20-30% of the time. The numbers, the method and an important caveat are in [BALANCE.md](BALANCE.md).

## 7. What was tested, and what was not

See [TESTING.md](TESTING.md).
