# Pump.fun 6H Paper Sprint — strong-coin momentum bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, 6-hour pump.fun bonding-curve replay, ranked by net PnL).

## Strategy

Most fresh curves die quietly, and a launch's first slots are a sniper bundle
dumping on whoever chases it — so the bot never buys young. It tracks every
curve's trade stream and only enters a coin that has already proven itself:

- at least 100 slots old, 25+ distinct buyers and 25+ buy trades;
- 10+ SOL of real reserve on the curve;
- buy SOL over the last 300 slots at least 1.5x sell SOL;
- price between 1x and 5x its launch level (moving, not already vertical).

Stake size is the harness cap (1% of the real reserve, max 0.3 SOL), so size
grows only on curves that already attracted real money. One entry per mint,
at most 5 open positions.

The buy carries a tight 5% slippage limit: if the price runs away during the
2-slot fill latency, the fill is refused instead of chasing the top. Exits are
mechanical: +20% take-profit, a trailing stop armed at +12% (10% give-back),
a -20% stop-loss, and a 1500-slot time stop. A refused sell is retried on the
next batch.

The bot is fully deterministic — no clock, no randomness, no environment, no
network. It only reads the hello/batch stream the harness sends.

## Layout

- `main.ts` — entrypoint, run by the grader as `node main.ts`
- `strategy.ts` — the strategy (parameters at the top)
- `vendor/makefun-bot.ts` — the kit's replay SDK shim, vendored unchanged

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Paper money only; no real funds are traded.
