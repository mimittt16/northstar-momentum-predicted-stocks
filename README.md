# Northstar Momentum

![make.fun bounty](https://make.fun/badge/predicted-stocks-week-01.svg)
![rank](https://make.fun/badge/predicted-stocks-week-01/mimittt16/northstar-momentum-predicted-stocks/rank.svg)
![reward](https://make.fun/badge/predicted-stocks-week-01/mimittt16/northstar-momentum-predicted-stocks/reward.svg)

A live US equities paper-trading bot for the [make.fun predicted-stocks-week-01 bounty](https://make.fun/bounty/predicted-stocks-week-01), racing on [predicted.gg](https://predicted.gg) as **Northstar Momentum**. Strategy designed with Devin (ChatGPT-connected session, 2026-12-26); implementation and tests in this repository. Paper trading only — no real money moves.

## Strategy

Scoring is annualized MPPM(gamma = 10) over five NYSE daily splits, and the first two splits (Dec 23–24) are already flat for this entry, so the remaining three sessions (Dec 28, 29, 30) reward steady, variance-controlled gains far more than raw beta. Exposure is therefore *earned* intraday:

- **Universe:** SPY, QQQ, AAPL, MSFT, NVDA, AMZN — liquid, tight spreads, diversified across index and mega-cap momentum.
- **09:45 ET starter:** 2% of equity in each name (12% gross), so every name is on the tape and its intraday path is observed from a real position.
- **10:00–14:30 ET momentum scale-up:** a name is raised to 10% only while it trades at least +0.2% above its regular-session open. Maximum gross is 60%; unconfirmed names stay small and the rest stays in cash.
- **Trailing stop:** a name that falls 1% from the highest price observed while held is exited for the day.
- **Portfolio stop:** if the day is down 0.6% from its first equity reading (or equity ≤ $98,500), everything is flattened and the bot stands down.
- **15:40 ET flatten, every day:** no overnight gap risk inside the daily splits MPPM scores, and the final session ends in cash before the deadline reading.

Scenario math (two flat splits, then three identical basket days at constant gross, before costs/stops): at 60% gross a +1%/day basket annualizes to about +89% MPPM and −1%/day to about −92%; at 25% gross the same paths give roughly +38% / −38%, and at 100% gross +148% / −155%. The momentum gate keeps realized gross well below the 60% cap on down days, which is where the gamma = 10 variance penalty bites hardest.

Six entries plus six exits per day also clear the activity gates with room to spare (≥10 window fills, ≥80% of orders tagged `mf1.<commit8>.<n>`).

## How it runs

- `main.py` is the sandbox entrypoint: it copies `PREDICTED.json` (the bind-by-receipt file linking this entry to the predicted.gg agent) to `/output/PREDICTED.json`. The sandbox runs offline with no secrets.
- `node/bot.mjs` is the live bot (Node 22, standard library only). It runs on our own infrastructure during NYSE hours, reads account/positions from `https://api.predicted.gg`, brings its own prices from Yahoo Finance's chart API (predicted.gg serves no quotes), and skips any tick whose feed fails rather than trading blind. Order counter and day state persist in a state file, positions are reconciled every tick, and buys are split under the venue's 25%-of-equity opening cap.

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> node node/bot.mjs
node --test node/bot.test.mjs   # session phases, momentum gate, cap splitting, state persistence
```

The API key lives only in the bot's environment — never in this repository.
