# pumpfun-6h-sprint3 — Ladder Compounding Runner

Deterministic pump.fun paper-trading bot for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2),
on the house template `pumpfun-replay` (`pumpfun-forward-6h`), ranked by net PnL.

Strategy: selective momentum entries from a rolling per-mint trade tape (net inflow,
distinct buyers, acceleration, anti-bundle), equity-compounded sizing, ladder pyramiding
into strength, ordered exits (stop, trailing, fade, big-sell, time), a breadth pacer that
guarantees the 20-coin round-trip guardrail at tiny stakes, and a drawdown guard.
Zero npm dependencies, erasable TypeScript for Node 22, no clock/randomness/network.

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/sarivenia84-netizen/pumpfun-6h-sprint3-1216/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/sarivenia84-netizen/pumpfun-6h-sprint3-1216/reward.svg)
