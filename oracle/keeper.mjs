// On-chain keeper: pushes aggregated venue prices to OutcomePriceOracle, lists new games,
// resolves finished ones and liquidates under-margined positions.
//
// MegaETH's ~10ms mini-blocks make sub-second price pushes practical, which is what keeps
// liquidation prices honest during a live game.
import { Contract } from "ethers";
import { readFileSync } from "node:fs";
import { MegaTxSender, megaProvider, withBackoff } from "./megaeth.mjs";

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
  "function scanPositions(uint256 fromId, uint256 toId) view returns (uint256[] liquidatable, uint256[] settleable)",
  "function liquidate(uint256)",
  "function settle(uint256)",
  "function maxPriceAge() view returns (uint256)",
  "function owner() view returns (address)",
];

const toE6 = (p) => BigInt(Math.round(Math.min(1, Math.max(0, p)) * 1e6));

export async function startKeeper({ feed, deploymentFile, privateKey, log = console.log }) {
  const d = JSON.parse(readFileSync(deploymentFile, "utf8"));
  const provider = megaProvider(process.env.RPC_URL || d.rpcUrl, d.chainId);
  const chainId = Number((await provider.getNetwork()).chainId);
  if (chainId !== d.chainId) throw new Error(`RPC is chain ${chainId}, deployment is for chain ${d.chainId}`);
  const sender = new MegaTxSender({ privateKey, provider, chainId, log });
  const me = sender.address;
  // Reads go through the provider; writes go through the MegaETH sender.
  const oracle = new Contract(d.oracle, ORACLE_ABI, provider);
  const ex = new Contract(d.exchange, EXCHANGE_ABI, provider);
  const send = (c, m, a) => sender.send(c, m, a);
  const explorer = (h) => (d.explorerUrl ? `${d.explorerUrl}/tx/${h}` : h);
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
  const state = { address: me, isOwner, autoList, pushes: 0, pushTxs: 0, pushMsTotal: 0, liquidations: 0, settlements: 0, lastPushMs: null, lastError: null, listed, chainId };
  const bal = await provider.getBalance(me);
  log(`[keeper] balance ${Number(bal) / 1e18} ETH${bal === 0n && d.faucetUrl ? ` — fund it at ${d.faucetUrl}` : ""}`);

  log(`[keeper] ${me} on chain ${d.chainId} — owner=${isOwner} autoList=${autoList} push every ${pushMs}ms`);

  async function syncListed() {
    const n = Number(await withBackoff(() => ex.marketCount()));
    for (let i = listed.size; i < n; i++) listed.add(await withBackoff(() => ex.marketIds(i)));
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
        await send(oracle, "pushPrices", [[m.marketId], [toE6(m.price)]]);
        onchain.set(m.marketId, toE6(m.price));
        await send(ex, "listMarket", [m.marketId, label, maxLevX * 100, cutoff, maxOI]);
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
      const t0 = Date.now();
      for (let i = 0; i < ids.length; i += 50) {
        await send(oracle, "pushPrices", [ids.slice(i, i + 50), prices.slice(i, i + 50)]);
      }
      state.lastPushMs = Date.now() - t0;
      state.pushTxs += Math.ceil(ids.length / 50);
      state.pushMsTotal += state.lastPushMs;
      state.avgPushMs = Math.round(state.pushMsTotal / state.pushTxs);
      ids.forEach((id, i) => { onchain.set(id, prices[i]); const m = feed.markets.get(id); if (m) m._pushedAt = nowS; });
      state.pushes += ids.length;
    } catch (e) {
      state.lastError = e.shortMessage || e.message;
      log(`[keeper] push failed: ${state.lastError}`);
    }
  }

  async function resolveFinished() {
    if (!isOwner) return;
    for (const id of listed) {
      if (resolved.has(id)) continue;
      const m = feed.markets.get(id);
      if (!m?.resolved || !m.result) continue;
      try {
        const [isRes] = await withBackoff(() => oracle.getResolution(id));
        if (!isRes) await send(oracle, "resolve", [id, m.result === "yes"]);
        resolved.add(id);
        log(`[keeper] resolved ${m.title}: ${m.result === "yes" ? m.yesLabel : m.noLabel} won`);
      } catch (e) {
        log(`[keeper] resolve failed: ${e.shortMessage || e.message}`);
      }
    }
  }

  // One eth_call per 500 positions (public RPC allows ~20 eth_call/s per IP).
  let scanFrom = 1;
  async function scanPositions() {
    const next = Number(await withBackoff(() => ex.nextPositionId()));
    for (let from = scanFrom; from < next; from += 500) {
      const [liq, settle] = await withBackoff(() => ex.scanPositions(from, from + 499));
      for (const id of settle) {
        try {
          const r = await send(ex, "settle", [id]);
          state.settlements++;
          log(`[keeper] settled #${id} ${explorer(r.transactionHash)}`);
        } catch (e) { log(`[keeper] settle #${id}: ${e.shortMessage || e.message}`); }
      }
      for (const id of liq) {
        try {
          const r = await send(ex, "liquidate", [id]);
          state.liquidations++;
          log(`[keeper] liquidated #${id} ${explorer(r.transactionHash)}`);
        } catch (e) { log(`[keeper] liquidate #${id}: ${e.shortMessage || e.message}`); }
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
      maxJump = await withBackoff(() => oracle.maxJump());
      maxAge = Number(await withBackoff(() => ex.maxPriceAge()));
    } catch (e) {
      state.lastError = e.shortMessage || e.message;
      log(`[keeper] loop error: ${state.lastError}`);
    } finally { slowBusy = false; }
  }, Number(process.env.SCAN_INTERVAL_MS || 3000));

  return state;
}
