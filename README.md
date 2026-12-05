[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/dewikagura/paper-bots-thirty-minutes/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/dewikagura/paper-bots-thirty-minutes/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Paper Bots, Thirty Minutes

A paper trading bot for the [make.fun bounty "Two Dollars, One Replay: Paper Bots, Thirty Minutes"](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b). It trades 10 SOL of paper money on replayed pump.fun bonding-curve data through the `agent-fun/replay/v2` protocol (NDJSON over stdin/stdout, Node 22, standard library only).

## Strategy

Most new pump.fun coins spike in their first seconds — before any bot can fill, given the 2-slot latency — and then decay. Chasing the opening frenzy buys the top. This bot does the opposite:

1. **Select on the opening buy.** A coin only becomes a candidate when its very first buy is large (≥ 4 SOL). In the dev window, big opening buys are the one early signal that predicts a real run; small openers are ignored outright.
2. **Buy the pullback, not the spike.** Once a candidate's price has peaked (≥ 1.5× its create price) and pulled back to 75% of that peak, while the curve is still alive (a trade in the last ~60 s) and holds real SOL (≥ 1 SOL), the bot buys once: 0.30 SOL for a ≥ 5 SOL opener, 0.05 SOL for a 4–5 SOL opener, capped at 1% of the real SOL reserve per reply (the protocol cap).
3. **Exit fast.** Take profit at +15% over the average entry, cut a disaster at −30%, trail 6% below the peak once the peak is 5% above entry, and never hold longer than ~300 s. Sells are sized so the curve quote never exceeds the real SOL reserve (partial sells when the curve has drained).
4. **Stay small and safe.** At most 5 open positions, at most 16 orders per batch, no shorts, no leverage. Max drawdown in the dev window is ~3%.

The bot is fully deterministic: no clock, no `Math.random`, no environment reads — every decision is a pure function of `hello` and the batches, so two executions produce byte-identical action logs.

## Files

- `main.ts` — the bot (run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, copied unchanged from the competition kit (`sdk/ts/makefun-bot.ts`).

## Local grading

From the competition kit root:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --stress
```

## License

MIT — see [LICENSE](LICENSE).
