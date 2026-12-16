# Ladder Compounding Runner

A deterministic, six-hour pump.fun paper-trading strategy for Node 22. It keeps a 40-slot per-mint tape and waits for mature coins with broad buying, positive and accelerating inflow, controlled momentum, and no dominant buyer.

Entries risk 15% of marked equity, clamped to 0.10–2.00 SOL and harness limits. Winners can receive three half-entry ladder adds, while a 10% stop, armed trailing stop, flow fade, large-sell exit, and 200-slot time limit control risk. A cash floor and 20% peak-equity drawdown guard limit new exposure.

To satisfy the round-trip breadth requirement, a pacer can make a 0.05 SOL entry when qualifying activity passes only the age, flow, buyer-count, and reserve checks. The pacer still respects cash and position limits. Completed qualifying round trips are counted from actual fills.

Run with the replay harness using `node main.ts`; the vendored shim handles stdin/stdout and this strategy has no dependencies, clock access, randomness, environment reads, or network access.
