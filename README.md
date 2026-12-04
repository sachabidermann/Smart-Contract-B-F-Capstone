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
npm test                 # 12 contract tests
npm run sim              # UI with simulated live games → http://localhost:8787
npm run server           # live Kalshi + Polymarket (falls back to sim if unreachable)
                         # behind an HTTPS proxy, Node's fetch needs NODE_USE_ENV_PROXY=1 (set by the npm script)
```

With no contracts deployed, the UI runs in **paper mode**: a $10k balance, live liquidations and settlement, all in the browser.

`node scripts/build-demo.mjs` bundles the UI and simulator into one standalone `demo.html` (paper mode, no backend). Add `--snapshot http://localhost:8787` to start it from the real games and prices of a running server instead.

### Deploy to MegaETH testnet

| | |
|---|---|
| Network | MegaETH Testnet, chain ID **6343** |
| RPC | `https://carrot.megaeth.com/rpc` (WebSocket `wss://carrot.megaeth.com/ws`) |
| Explorer | https://testnet-mega.etherscan.io |
| Faucet | https://testnet.megaeth.com (1 ETH per 24h) |

1. **Dry run first, no wallet needed:** `npm run simulate:megaeth` deploys and runs the full lifecycle (fund pool, push prices, list, open, liquidate, resolve, settle) on the live MegaETH EVM through `eth_callMany`. It also prints real gas costs; a full deploy is about 0.0002 ETH.
2. Create a **fresh, testnet-only** key and get testnet ETH for it from the faucet.
3. `cp .env.example .env`, then set `DEPLOYER_KEY` and `KEEPER_KEY` (the same key is fine).
4. Deploy and run:
   ```bash
   npm run deploy:megaeth     # writes deployments/megaeth.json, seeds 250k mUSDC, prints explorer links
   npm run server             # feed + keeper; the keeper lists live games on-chain and pushes prices every second
   npm run markets:megaeth    # inspect listed markets and oracle prices
   ```
5. Open http://localhost:8787 and click **Connect wallet** (it adds or switches to MegaETH Testnet). Hit **Faucet** for mUSDC, then trade.

#### How it's tuned for MegaETH

| MegaETH behaviour | What the code does |
|---|---|
| Dual gas model: storage gas on top of compute gas, which local EVMs can't see | Gas is always estimated by the MegaETH RPC, plus 20–25% headroom. Hardhat's `gasMultiplier` is 1.2. |
| Fixed 0.001 gwei base fee, 0 tip | The keeper reads fees from the chain and never falls back to ethers' 1 gwei default tip, which would cost about 1,000× more. |
| 10ms mini-blocks | The keeper submits with `realtime_sendRawTransaction`, which returns the receipt in the same call. A price push takes tens of milliseconds instead of waiting on ethers' 4s receipt polling. The wallet UI polls every 250ms. |
| Public RPC allows about 20 `eth_call`/s per IP | `scanPositions` and `getTraderPositions` return what the keeper and UI need in one call each. Reads back off on HTTP 429 / `-32005`. |
| Reading `block.timestamp` or oracle data caps a transaction at 20M compute gas | Every trading function uses well under 1M compute gas. |
| 98/100 gas forwarding, 512 KB code limit | No gas-forwarding math in the contracts, and the largest contract is about 13 KB. |

### Hosted site (GitHub Pages)

`node scripts/build-site.mjs` builds a fully client-side site into `docs/`. The browser pulls live Polymarket prices directly (Polymarket and the MegaETH RPC both allow cross-origin requests; Kalshi doesn't, so the hosted site is Polymarket-only) and trades on the deployed MegaETH contracts through MetaMask or Rabby.

To publish it: GitHub → **Settings → Pages → Build and deployment → Deploy from a branch**, pick the branch and the `/docs` folder. Pages on a private repo needs a paid GitHub plan; otherwise make the repo public.

On-chain trading needs the keeper running somewhere (`npm run server` with `KEEPER_KEY` set), so oracle prices stay under 30 seconds old.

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
