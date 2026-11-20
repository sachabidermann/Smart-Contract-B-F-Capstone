// On-chain keeper: pushes aggregated venue prices to OutcomePriceOracle, lists new games,
// resolves finished ones and liquidates under-margined positions.
//
// MegaETH's ~10ms mini-blocks make sub-second price pushes practical, which is what keeps
// liquidation prices honest during a live game.
import { Contract, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { readFileSync } from "node:fs";

const ORACLE_ABI = [
  "function pushPrices(bytes32[] ids, uint64[] yesPrices)",
  "function resolve(bytes32 id, bool yesWon)",
  "function getPrice(bytes32) view returns (uint64 price, uint64 updatedAt)",
  "function getResolution(bytes32) view returns (bool resolved, bool yesWon)",
  "function maxJump() view returns (uint64)",
  "function owner() view returns (address)",
];
const EXCHANGE_ABI = [
  "function listMarket(bytes32 id, string label, uint32 maxLeverage, uint64 tradingCutoff, uint256 maxOpenInterest)",
  "function marketCount() view returns (uint256)",
  "function marketIds(uint256) view returns (bytes32)",
  "function nextPositionId() view returns (uint256)",
  "function positions(uint256) view returns (address trader, bytes32 marketId, uint8 side, bool open, uint64 entryPrice, uint64 openedAt, uint128 collateral, uint128 size, uint128 reserved)",
  "function isLiquidatable(uint256) view returns (bool)",
  "function liquidate(uint256)",
  "function settle(uint256)",
  "function maxPriceAge() view returns (uint256)",
  "function owner() view returns (address)",
];

const toE6 = (p) => BigInt(Math.round(Math.min(1, Math.max(0, p)) * 1e6));

export async function startKeeper({ feed, deploymentFile, privateKey, log = console.log }) {
  const d = JSON.parse(readFileSync(deploymentFile, "utf8"));
  const provider = new JsonRpcProvider(process.env.RPC_URL || d.rpcUrl, d.chainId);
  const signer = new NonceManager(new Wallet(privateKey, provider));
  const me = await signer.getAddress();
  const oracle = new Contract(d.oracle, ORACLE_ABI, signer);
  const ex = new Contract(d.exchange, EXCHANGE_ABI, signer);

  const isOwner = (await ex.owner()).toLowerCase() === me.toLowerCase();
  const autoList = isOwner && process.env.AUTO_LIST !== "0";
  const maxLevX = Number(process.env.LIST_MAX_LEVERAGE || 10);
  const maxOI = BigInt(process.env.LIST_MAX_OI_USDC || 50_000) * 1_000_000n;
  const pushMs = Number(process.env.PUSH_INTERVAL_MS || 1000);
  const cutoffBuffer = Number(process.env.LIST_CUTOFF_SECONDS || 300);

  const listed = new Set(); // marketIds listed on-chain
  const onchain = new Map(); // marketId -> last pushed price e6
  const resolved = new Set();
  let maxJump = await oracle.maxJump();
  let maxAge = Number(await ex.maxPriceAge());
  const state = { address: me, isOwner, autoList, pushes: 0, liquidations: 0, lastError: null, listed };

  log(`[keeper] ${me} on chain ${d.chainId} — owner=${isOwner} autoList=${autoList} push every ${pushMs}ms`);

  async function syncListed() {
    const n = Number(await ex.marketCount());
    for (let i = listed.size; i < n; i++) listed.add(await ex.marketIds(i));
  }

  async function listNew() {
    if (!autoList) return;
    for (const m of feed.list()) {
      if (listed.has(m.marketId) || m.resolved || !m.live) continue;
      if (m.price < 0.05 || m.price > 0.95) continue;
      const close = m.closeTime ? Math.floor(new Date(m.closeTime).getTime() / 1000) : 0;
      // Stop new entries CUTOFF seconds before expected close (default 5 min).
      const cutoff = close > 0 ? close - cutoffBuffer : Math.floor(Date.now() / 1000) + 3 * 3600;
      if (cutoff <= Math.floor(Date.now() / 1000) + 60) continue;
      const label = `${m.league}: ${m.title} — ${m.yesLabel}`.slice(0, 120);
      try {
        // Seed the price first so the market is immediately tradable.
        await (await oracle.pushPrices([m.marketId], [toE6(m.price)])).wait();
        onchain.set(m.marketId, toE6(m.price));
        await (await ex.listMarket(m.marketId, label, maxLevX * 100, cutoff, maxOI)).wait();
        listed.add(m.marketId);
        log(`[keeper] listed ${label}`);
      } catch (e) {
        state.lastError = e.shortMessage || e.message;
        log(`[keeper] list failed: ${state.lastError}`);
        return;
      }
    }
  }

  async function pushPrices() {
    const ids = [], prices = [];
    const nowS = Math.floor(Date.now() / 1000);
    for (const id of listed) {
      if (resolved.has(id)) continue;
      const m = feed.markets.get(id);
      if (!m || m.resolved) continue;
      let target = toE6(m.price);
      const last = onchain.get(id);
      // Respect the oracle circuit breaker: walk large moves in maxJump-sized steps.
      if (last != null && maxJump > 0n) {
        const lim = (maxJump * 99n) / 100n;
        if (target > last + lim) target = last + lim;
        if (last > lim && target < last - lim) target = last - lim;
      }
      const stale = (m._pushedAt || 0) < nowS - Math.max(1, Math.floor(maxAge / 3));
      if (last === target && !stale) continue;
      ids.push(id); prices.push(target);
    }
    if (!ids.length) return;
    try {
      for (let i = 0; i < ids.length; i += 50) {
        const tx = await oracle.pushPrices(ids.slice(i, i + 50), prices.slice(i, i + 50));
        await tx.wait();
      }
      ids.forEach((id, i) => { onchain.set(id, prices[i]); const m = feed.markets.get(id); if (m) m._pushedAt = nowS; });
      state.pushes += ids.length;
    } catch (e) {
      state.lastError = e.shortMessage || e.message;
      log(`[keeper] push failed: ${state.lastError}`);
      signer.reset();
    }
  }

  async function resolveFinished() {
    if (!isOwner) return;
    for (const id of listed) {
      if (resolved.has(id)) continue;
      const m = feed.markets.get(id);
      if (!m?.resolved || !m.result) continue;
      try {
        const [isRes] = await oracle.getResolution(id);
        if (!isRes) await (await oracle.resolve(id, m.result === "yes")).wait();
        resolved.add(id);
        log(`[keeper] resolved ${m.title}: ${m.result === "yes" ? m.yesLabel : m.noLabel} won`);
      } catch (e) {
        log(`[keeper] resolve failed: ${e.shortMessage || e.message}`);
      }
    }
  }

  const closedPositions = new Set();
  async function scanPositions() {
    const next = Number(await ex.nextPositionId());
    for (let i = 1; i < next; i++) {
      if (closedPositions.has(i)) continue;
      const p = await ex.positions(i);
      if (!p.open) { closedPositions.add(i); continue; }
      try {
        if (resolved.has(p.marketId)) {
          await (await ex.settle(i)).wait();
          log(`[keeper] settled #${i}`);
        } else if (await ex.isLiquidatable(i)) {
          await (await ex.liquidate(i)).wait();
          state.liquidations++;
          log(`[keeper] liquidated #${i}`);
        }
      } catch (e) {
        log(`[keeper] position #${i}: ${e.shortMessage || e.message}`);
        signer.reset();
      }
    }
  }

  await syncListed();
  let busy = false;
  setInterval(async () => {
    if (busy) return; busy = true;
    try { await pushPrices(); } finally { busy = false; }
  }, pushMs);

  let slowBusy = false;
  setInterval(async () => {
    if (slowBusy) return; slowBusy = true;
    try {
      await syncListed();
      await listNew();
      await resolveFinished();
      await scanPositions();
      maxJump = await oracle.maxJump();
      maxAge = Number(await ex.maxPriceAge());
    } catch (e) {
      state.lastError = e.shortMessage || e.message;
      log(`[keeper] loop error: ${state.lastError}`);
    } finally { slowBusy = false; }
  }, Number(process.env.SCAN_INTERVAL_MS || 3000));

  return state;
}
