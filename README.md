[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/15315980484c-lgtm/pump-clean-makefun/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/15315980484c-lgtm/pump-clean-makefun/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

# pump-clean-makefun

Deterministic paper-trading bot for the make.fun Clean Pump.fun 6H Paper
Trading Benchmark. It speaks `agent-fun/replay/v2`: hello/batch/done NDJSON
on stdin, one reply per batch on stdout echoing the batch `seq`. No network,
no clock, no randomness — the same stream always produces byte-identical
orders.

## Strategy

- **Entries**: only coins that already hold real SOL reserve (the 1%-of-reserve
  size cap means a ≥0.01 SOL round trip needs ≥1 SOL of reserve), with a broad
  set of recent buyers, decayed buy flow dominating sell flow, and moderate
  upward momentum over ~200 slots (parabolic moves are skipped).
- **Sizing**: small stakes, 0.011–0.025 SOL, always inside the reserve cap;
  at most 4 concurrent positions; a mint is never bought twice.
- **Exits**: −8% stop, +20% take-profit, trailing stop after a +15% peak,
  sell-flow-flip exit, big-sell exit, and a hard time exit (~500 slots).
- **Pacing**: entry thresholds relax in steps as the 6-hour window runs down
  so the bot still completes ≥20 round trips of ≥0.01 SOL; near the end it
  sells everything itself instead of relying on the harness flatten.

## Run

```sh
node main.ts        # reads hello/batch/done NDJSON on stdin
node --test main.test.ts
```

Node 22.18+ (TypeScript is stripped natively). Zero dependencies.

## License

MIT — see [LICENSE](LICENSE).
