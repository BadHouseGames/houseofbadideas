# Balance report

All numbers live in [`src/config.ts`](src/config.ts). Re-run this report with `npm run balance`.

## Final numbers

| Day | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | Sum |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Quota in the brief | 300 | 500 | 800 | 1,200 | 1,800 | 2,700 | 4,000 | 6,000 | 9,000 | 13,000 | 19,000 | 28,000 | 86,300 |
| **Tuned quota (in the game)** | **10** | **15** | **20** | **30** | **45** | **65** | **100** | **145** | **210** | **300** | **430** | **620** | **1,990** |

- Ticket income: unchanged, 3 per completed day + 1 for the first win at each game each day.
- Items: unchanged, effects and prices exactly as in the brief.
- Everything else (start bank $1,000, minimum bets, 50% maximum bet, every payout table) was not touched, as instructed.

## Completion rate with the tuned quotas

8,000 simulated runs per cell, real game maths and bank rules.

| Team | Cautious | Average | Reckless |
|---|---|---|---|
| 1 player | 18.1% | **26.3%** | 11.2% |
| 4 players | 19.2% | **28.3%** | 11.0% |
| 8 players | 13.8% | **22.8%** | 11.4% |

Average strategy, mean of the three team sizes: **25.8%** (target 20-30%). Standard error per cell is about 0.5 percentage points.

## Completion rate with the quotas from the brief

| Team | Cautious | Average | Reckless |
|---|---|---|---|
| 1 player | 0.0% | 0.0% | 0.2% |
| 4 players | 0.0% | 0.0% | 0.1% |
| 8 players | 0.0% | 0.0% | 0.1% |

(3,000 runs per cell.)

## Why the quotas had to drop this far

Every game returns 96-98% of what is staked, so between payments the bank is, at best, a fair game. For a fair game the expected total a team can ever pay out is its starting bank, which gives a hard ceiling:

> chance of paying every quota ≤ start bank ÷ sum of quotas

With the brief's quotas that ceiling is 1,000 ÷ 86,300 = **1.2%**, for any strategy at all. To reach 20-30% the quotas must sum to roughly 2-3 times the starting bank, which is what the tuned table does. Items raise the ceiling a little (a Bribe is worth 15% of one quota; Insurance is worth half of one lost stake) but nowhere near a factor of 40. Raising Ticket income was tried (8 per day + 3 per first win) and moved the average team by only 1-2 percentage points, so it was left alone.

**Side effect you should know about:** the tuned quotas are small next to the fixed $1,000 bank and the fixed minimum bets ($100 on floor 3, $250 on floor 4). The first seven days can be paid without betting at all (they sum to $285), and the emergency loan (50% of the quota) is smaller than the minimum bet on floors 3-4, so it rarely rescues a late run. The pressure comes from the last five days, which need $1,705. If you would rather keep quotas near the brief's scale, the lever that works is the one this task was not allowed to touch: a smaller edge is not enough, so it would have to be a bigger start bank relative to the quotas, or quotas that scale with the bank. That is a design decision for you.

## How the simulated teams play

`sim/balance.ts`. Each player gets 40 betting turns per day (one bet every ~7.5 s). The floor's 6 games are drawn like in the real game and each bet picks one at random.

| | Cautious | Average | Reckless |
|---|---|---|---|
| Normal stake | 4% of bank | 10% of bank | 30% of bank |
| Bets when it is their turn | 50% | 70% | 90% |
| Stops once bank ≥ quota + … | 0.5 × tomorrow's quota | 1 × tomorrow's quota | 3 × tomorrow's quota |
| Bet type | safest option (red, Banker, cash out 1.5x, 2 safe tiles…) | middle option (dozen, Player, cash out 2x, 4 safe tiles…) | long shot (single number, Tie, 5x, hard tower…) |
| Shop | Bribe, Insurance, Second Chance, Coffee, Lucky Sock | most items | All In first, then whatever is shiny |

All strategies switch to one "we need this" bet in the last quarter of the day if the bank is still short: the smallest stake that can close the gap, on a 2x / 3x / long-shot bet as needed. Stakes always respect the minimum bet and the 50% maximum; the emergency loan is taken once when the bank is below the minimum bet.

This is a model of people, not a proof. "Average" here means "bets a tenth of the bank on medium-risk bets and stops once tomorrow is covered". Real groups will vary, mostly downwards when one friend goes reckless: one reckless player in the model behaves like the right-hand column.
