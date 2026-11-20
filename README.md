# LeverBet: leveraged live sports markets on MegaETH

Go long either team in a live game with up to 20x leverage. Prices are win probabilities pulled live from **Kalshi** and **Polymarket**. Every position has a **liquidation price**: the win probability where your margin runs out. Settlement and margin run on-chain, on the **MegaETH testnet**.

```
 Kalshi API ─┐                     ┌─ SSE ──► Trading UI (app/)
             ├─► oracle/feed.mjs ──┤
 Polymarket ─┘   (aggregate, fair  └─ keeper.mjs ──► MegaETH testnet
 (sim fallback)   price per game)      push prices ~1s     ├─ OutcomePriceOracle
                                       list / resolve      ├─ LeveragedOutcomeExchange
                                       liquidate / settle  └─ MockUSDC
```

## How the pricing works

A game market's YES price `p` is the probability that team A wins, and `1 − p` is the price for team B. Backing either team is a **long** on that side's price, so both sides use the same math:

| | |
|---|---|
| notional | `collateral × leverage` |
| shares | `notional / entry` (each share pays $1 if that side wins) |
| PnL | `shares × (mark − entry)` |
| **liquidation price** | `entry × (1 − 1/L) / (1 − maintenanceMargin)` |

Example: you back the Lakers at 50¢ with 10x leverage and 5% maintenance margin. You get liquidated when the Lakers' win probability drops to **47.4%**.

**The pool is the counterparty.** LPs deposit USDC. When a position opens, the pool **reserves that position's maximum payout**, `shares × (1 − entry)`. Winners always get paid, even when a buzzer-beater moves the price from 60% to 100% in one block. If a game ends with a gap straight through someone's liquidation price, their loss still stops at their collateral, so the system never takes on bad debt. The local end-to-end run showed this: a game jumped from 59% to 0 and both positions settled at exactly −collateral.

**Risk controls:**
* per-market max leverage
* a trading cutoff before the final whistle
* a 3–97% price band for opening positions
* an open-interest cap
* a pool utilisation cap
* a max allowed price age
* an oracle circuit breaker that limits how far one update can move the price
* a UI leverage cap that shrinks near 0%/100% and over the last 30 minutes of a game

## Repo layout

| Path | What |
|---|---|
| `contracts/LeveragedOutcomeExchange.sol` | margin engine: LP pool, open/close/add collateral, liquidate, settle |
| `contracts/OutcomePriceOracle.sol` | keeper-pushed YES prices + resolution, with circuit breaker |
| `contracts/MockUSDC.sol` | 6-decimal test stablecoin with a faucet |
| `oracle/adapters/` | `kalshi.mjs`, `polymarket.mjs`, `simulator.mjs` |
| `oracle/feed.mjs` | merges the venues into one fair price per game (mid if spread ≤ 12¢, otherwise last trade) |
| `oracle/keeper.mjs` | pushes prices, auto-lists live games, resolves finished ones, liquidates and settles |
| `oracle/server.mjs` | API + SSE stream + serves the UI |
| `shared/risk.mjs` | position math shared by the UI and Node, mirrors the contract |
| `app/` | trading UI (no build step) |

## Run it

```bash
npm install
npm test                 # 11 contract tests
npm run sim              # UI with simulated live games → http://localhost:8787
npm run server           # live Kalshi + Polymarket (falls back to sim if unreachable)
                         # behind an HTTPS proxy, Node's fetch needs NODE_USE_ENV_PROXY=1 (set by the npm script)
```

With no contracts deployed, the UI runs in **paper mode**: a $10k balance, live liquidations and settlement, all in the browser.

`node scripts/build-demo.mjs` bundles the UI and simulator into one standalone `demo.html` (paper mode, no backend). Add `--snapshot http://localhost:8787` to start it from the real games and prices of a running server instead.

### Deploy to MegaETH testnet

1. Get testnet ETH from the MegaETH faucet for a **fresh, testnet-only** key.
2. `cp .env.example .env`, then fill in `DEPLOYER_KEY` and `KEEPER_KEY` (the same key is fine). Check the RPC URL and chain ID (defaults: `https://carrot.megaeth.com/rpc`, `6342`) against [docs.megaeth.com](https://docs.megaeth.com).
3. Deploy and seed the pool:
   ```bash
   npm run deploy:megaeth     # writes deployments/megaeth.json, seeds 250k mUSDC
   npm run server             # starts feed + keeper; keeper lists live games on-chain
   npm run markets:megaeth    # inspect listed markets / oracle prices
   ```
4. Open the UI, click **Connect wallet** (it adds or switches to MegaETH), hit **Faucet** for mUSDC, and trade.

MegaETH's millisecond blocks are why this design works. The keeper pushes prices every second (`PUSH_INTERVAL_MS`), so on-chain prices and liquidation checks stay close to the live game.

### Local chain

```bash
npx hardhat node
npm run deploy:local
KEEPER_KEY=<hardhat account #0 key> DEPLOYMENT=deployments/localhost.json npm run sim
```

## Known gaps / next steps

* **Oracle trust:** keepers are permissioned, and only the owner can resolve markets. Before anything beyond testnet, move resolution to UMA's Optimistic Oracle or Chainlink Functions and require multiple keepers to sign.
* **Latency:** the adapters poll. Switch to the Polymarket CLOB WebSocket and the Kalshi WebSocket (`ticker` channel) for tick-level prices.
* **LP share price** ignores unrealised trader PnL. Mark positions to market or use epoch withdrawals.
* **Cross-venue matching:** many games trade on both venues (Kalshi says "Buffalo", Polymarket says "Sabres"), so they show up twice. Matching the same game across Kalshi and Polymarket into one blended price is a natural extension of `feed.mjs`.
* **Compliance:** leveraged sports wagering is heavily regulated in most places. This is a testnet capstone using mock USDC only.
