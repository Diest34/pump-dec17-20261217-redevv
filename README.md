# pump-dec17-20261217-redevv

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Diest34/pump-dec17-20261217-redevv/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Diest34/pump-dec17-20261217-redevv/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay sprint. The core strategy buys only inside a flow-confirmed burst: price up at least 8% over two minutes, buy flow dominating sell flow, several distinct buyers, and enough real SOL reserve that the harness size cap allows a meaningful order. Exits are fast and mechanical — +15% take-profit, -7% stop-loss, a trailing stop once a position is comfortably green, and time stops so capital keeps rotating. A second tiny "filler" tier (0.012 SOL, tightly stopped) keeps the distinct-coin count on pace for the 20-coin guardrail when core entries are scarce. Each mint is traded at most once; there is no clock, randomness, network, or environment access, so two runs on the same data produce identical orders. Paper money only — no real funds are traded.

On the kit's development window (`grade-local`, process driver) this bot finished with a positive net PnL and met the guardrails (23 coins with a round trip of at least 0.01 SOL, drawdown well under the cap). The final window is different data, so that result is a sanity check, not a promise.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol over stdin/stdout, as the make.fun grader drives it. `main.ts` is a thin entrypoint, `strategy.ts` holds all decisions, and `vendor/makefun-bot.ts` is the kit's protocol shim copied unchanged.

Tests (synthetic protocol batches, no network):

```sh
node --test strategy.test.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=y12bs3e6&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
