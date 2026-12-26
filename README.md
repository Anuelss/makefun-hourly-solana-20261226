# Hourly Solana Trading Bot Sprint (Dec 26)

![competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Anuelss/makefun-hourly-solana-20261226/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Anuelss/makefun-hourly-solana-20261226/reward.svg)

A deterministic TypeScript trading bot for the make.fun hourly Solana bars
replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for a final
72 hour window ranked by net PnL against a buy and hold baseline.

## Strategy

- Deploys a diversified core on the first bar, since a 72 bar window leaves
  no time to wait for long indicators.
- Rebalances every 6 bars into the four strongest symbols. Each symbol is
  scored by EMA trend plus 12h and 24h momentum, normalised by realised
  volatility, with mild inverse volatility position sizing.
- A market regime ladder sets total exposure from median 24h momentum and
  breadth: near full in a broad uptrend, mostly cash in a broad downtrend.
- Wide stop loss and trailing stop between rebalances, with a cooldown so a
  stopped symbol is not bought straight back.
- A no trade band and a pool impact guard keep fee and slippage drag low.
- A portfolio drawdown brake halves exposure deep below peak equity, and a
  small late probe trade guarantees the minimum trade count in cash regimes.

The bot is a pure function of the bars it receives: no clock, no randomness,
no network, so two runs produce byte identical action logs.

## Layout

- `main.ts` entrypoint, run by the grader with Node 22.
- `vendor/makefun-bars.ts` the kit protocol shim, copied unchanged.

Entry for make.fun: https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2
