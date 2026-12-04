// Builds a static, fully client-side LeverBet site into docs/ for GitHub Pages (or any static host).
//   node scripts/build-site.mjs [deployments/megaeth.json]
//
// The browser talks to everything directly — both allow cross-origin requests:
//   * Polymarket Gamma API → live game prices, scores, clocks (polled every few seconds)
//   * MegaETH testnet RPC  → which games are listed on-chain (trading needs a wallet)
// Kalshi blocks browser (CORS) requests, so the static site uses Polymarket only. The keeper
// (npm run server, run anywhere) still pushes prices on-chain and liquidates/settles.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";

const r = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const depFile = process.argv[2] || "deployments/megaeth.json";
const deployment = JSON.parse(r(depFile));
const outDir = new URL("../docs/", import.meta.url);
mkdirSync(new URL("vendor/", outDir), { recursive: true });
copyFileSync(new URL("../node_modules/ethers/dist/ethers.min.js", import.meta.url), new URL("vendor/ethers.min.js", outDir));
writeFileSync(new URL(".nojekyll", outDir), "");

const strip = (s) => s.replace(/^export /gm, "").replace(/^import .*$/gm, "");
const risk = strip(r("shared/risk.mjs"));
const leagues = strip(r("oracle/adapters/leagues.mjs"));
const poly = strip(r("oracle/adapters/polymarket.mjs")).replace(/process\.env\.\w+/g, "undefined");
const polyWs = strip(r("oracle/adapters/polymarket-ws.mjs"));
// Bake Polymarket's league → series ids in, so the first page load skips a round trip.
let seriesSeed = "";
try {
  const SPORTS = ["nba", "nfl", "nhl", "cfb", "cbb", "epl", "mlb"], map = {};
  for (const x of await (await fetch("https://gamma-api.polymarket.com/sports", { signal: AbortSignal.timeout(8000) })).json()) if (SPORTS.includes(x.sport) && x.series) map[x.sport] = x.series;
  if (Object.keys(map).length) seriesSeed = `seriesCache = { at: Date.now(), map: ${JSON.stringify(map)} };`;
} catch (e) { console.warn("could not prefetch Polymarket series ids:", e.message); }
const app = r("app/app.js")
  .replace(/^import .*$/m, "")
  .replace(/import\("\/vendor\/ethers\.min\.js"\)/g, 'import("./vendor/ethers.min.js")');

const html = r("app/index.html");
const head = html.split("<body>")[0]
  .replace(/<link rel="stylesheet" href="\/styles.css" \/>/, `<style>\n${r("app/styles.css")}\n</style>`)
  .replace("<title>LeverBet — Live Leveraged Sports Markets</title>", "<title>LeverBet</title>");
const body = html.split("<body>")[1].split("</body>")[0].replace(/<script[^>]*src="\/app.js"[^>]*><\/script>/, "");

const feed = `
import { id as __keccak, JsonRpcProvider as __Rpc, Contract as __Contract } from "./vendor/ethers.min.js";
const __DEP = ${JSON.stringify(deployment)};
const __MAX_SPREAD = 0.12, __ORACLE_FRESH_MS = 30000;
function __fair(q) {
  if (q.resolved && q.result) return q.result === "yes" ? 1 : 0;
  if (q.bid != null && q.ask != null && q.ask > 0 && q.ask - q.bid <= __MAX_SPREAD) return (q.bid + q.ask) / 2;
  if (q.last != null && q.last > 0) return q.last;
  return q.indicative;
}
const __mk = new Map(), __hist = new Map(), __subs = [], __tok = new Map();
const __status = { polymarket: { ok: false, count: 0 } };
const __oracle = new Map(); // marketId -> { p, t } from PriceUpdated events
let __onchain = new Set(), __pending = new Map(), __flushT = null;

// Batch UI notifications to one per animation frame.
function __emit(m) { __pending.set(m.marketId, m); if (!__flushT) __flushT = requestAnimationFrame(() => { const c = [...__pending.values()]; __pending.clear(); __flushT = null; __subs.forEach((f) => f(c)); }); }

// Price shown/traded: the on-chain oracle when it is fresh (that's what the exchange fills at), else the live venue book.
function __update(base, patch) {
  const m = { ...base, ...patch, updatedAt: Date.now() };
  m.venuePrice = __fair(m);
  const o = __oracle.get(m.marketId);
  if (o) { m.oracle = o.p; m.oracleAt = o.t; m.onchain = true; }
  m.onchain = m.onchain || __onchain.has(m.marketId);
  m.price = o && Date.now() - o.t < __ORACLE_FRESH_MS && !m.resolved ? o.p : m.venuePrice;
  if (m.price == null || Number.isNaN(m.price)) return;
  const prev = __mk.get(m.marketId);
  __mk.set(m.marketId, m);
  const h = __hist.get(m.marketId) || [];
  if (!prev || prev.price !== m.price || m.updatedAt - (h.at(-1)?.[0] || 0) > 5000) { h.push([m.updatedAt, m.price]); if (h.length > 3600) h.shift(); __hist.set(m.marketId, h); }
  __emit(m);
}

// 1) Polymarket CLOB WebSocket: tick-level order book.
const __stream = new PolyStream((token, q) => {
  const m = __mk.get(__tok.get(token));
  if (m && !m.resolved) __update(m, { bid: q.bid ?? m.bid, ask: q.ask ?? m.ask, last: q.last ?? m.last, streaming: true });
});

// 2) Gamma snapshot every 10s: games, scores, clocks, new markets.
async function __poll() {
  try {
    const qs = await fetchPolymarket({ signal: AbortSignal.timeout(8000) });
    for (const q of qs) {
      const id = __keccak(q.source + ":" + q.ticker);
      if (q.yesToken) __tok.set(q.yesToken, id);
      const live = q.yesToken && __stream.quotes.get(q.yesToken);
      __update({ ...q, marketId: id }, live && !q.resolved ? { bid: live.bid ?? q.bid, ask: live.ask ?? q.ask, last: live.last ?? q.last, streaming: true } : {});
    }
    __stream.subscribe(qs.filter((q) => !q.resolved).map((q) => q.yesToken));
    __status.polymarket = { ok: true, count: qs.length, at: Date.now() };
  } catch (e) {
    __status.polymarket = { ok: false, error: String(e.message || e), at: Date.now() };
  }
}

// 3) Your on-chain oracle: PriceUpdated events pushed live over MegaETH's WebSocket.
const __TOPIC = __keccak("PriceUpdated(bytes32,uint64,uint64)");
function __onLog(l) {
  const id = l.topics[1], p = Number(BigInt("0x" + l.data.slice(2, 66))) / 1e6;
  __oracle.set(id, { p, t: Date.now() });
  __onchain.add(id);
  const m = __mk.get(id);
  if (m) __update(m, {});
}
let __oracleWs = null, __oracleOk = false, __oracleTicks = 0;
function __connectOracle() {
  const ws = (__oracleWs = new WebSocket(__DEP.wsUrl || "wss://carrot.megaeth.com/ws"));
  ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["logs", { address: __DEP.oracle, topics: [__TOPIC] }] }));
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id === 1 && msg.result) __oracleOk = true;
    const r = msg.params?.result;
    if (!r) return;
    for (const l of Array.isArray(r) ? r : [r]) { __oracleTicks++; __onLog(l); }
  };
  ws.onclose = () => { __oracleOk = false; setTimeout(__connectOracle, 1000); };
}
// Seed from the last ~20s of pushes (keeper heartbeats every listed market at least every 10s).
const __rpc = new __Rpc(__DEP.rpcUrl, __DEP.chainId, { staticNetwork: true, batchMaxCount: 10 });
async function __seedOracle() {
  try {
    const head = await __rpc.getBlockNumber();
    const logs = await __rpc.getLogs({ address: __DEP.oracle, topics: [__TOPIC], fromBlock: Math.max(0, head - 20), toBlock: head });
    const now = Date.now();
    for (const l of logs) { const id = l.topics[1]; __oracle.set(id, { p: Number(BigInt(l.data.slice(0, 66))) / 1e6, t: now - (head - l.blockNumber) * 1000 }); __onchain.add(id); }
    for (const id of __oracle.keys()) { const m = __mk.get(id); if (m) __update(m, {}); }
  } catch (e) { console.warn("oracle seed failed", e); }
}
// Full list of listed markets (for games the keeper no longer pushes), fetched gently.
const __ex = new __Contract(__DEP.exchange, ["function marketCount() view returns (uint256)", "function marketIds(uint256) view returns (bytes32)"], __rpc);
let __synced = 0;
async function __syncOnchain() {
  try {
    const n = Number(await __ex.marketCount());
    for (; __synced < n; ) {
      const idx = []; for (let i = __synced; i < Math.min(n, __synced + 10); i++) idx.push(i);
      (await Promise.all(idx.map((i) => __ex.marketIds(i)))).forEach((id) => __onchain.add(id));
      __synced += idx.length;
      await new Promise((r) => setTimeout(r, 700));
    }
    for (const m of __mk.values()) if (!m.onchain && __onchain.has(m.marketId)) __update(m, {});
  } catch (e) { console.warn("on-chain market sync failed", e); }
}

__poll().then(__seedOracle).then(__syncOnchain);
__connectOracle();
setInterval(__poll, 10000);
setInterval(__syncOnchain, 60000);

window.EventSource = class {
  constructor() {
    this.l = {};
    const snap = () => this.l.snapshot && this.l.snapshot({ data: JSON.stringify([...__mk.values()]) });
    const trySnap = () => (__mk.size ? snap() : setTimeout(trySnap, 100));
    setTimeout(() => { this.onopen && this.onopen(); trySnap(); }, 0);
    __subs.push((c) => this.l.prices && this.l.prices({ data: JSON.stringify(c) }));
  }
  addEventListener(t, f) { this.l[t] = f; }
};
const __realFetch = window.fetch.bind(window);
window.fetch = async (u, o) => {
  const s = String(u), J = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
  if (s.startsWith("/api/status")) {
    const src = {};
    if (__status.polymarket.ok) src[__stream.connected ? "Polymarket ⚡" : "Polymarket"] = __status.polymarket;
    if (__oracleOk) src["Oracle"] = { ok: true, count: __oracle.size };
    return J({ sources: Object.keys(src).length ? src : __status });
  }
  if (s.startsWith("/api/config")) return J({ deployment: __DEP, keeper: true });
  if (s.startsWith("/api/history/")) return J(__hist.get(s.split("/").pop()) || []);
  if (s.startsWith("/api/markets")) return J([...__mk.values()]);
  return __realFetch(u, o);
};
`;

const page = `${head}<body>
${body}
<script type="module">
${risk}
${leagues}
${poly}
${seriesSeed}
${polyWs}
${feed}
${app}
document.querySelector(".fineprint").innerHTML = 'Live prices: Polymarket order book (WebSocket) + your on-chain oracle on MegaETH, streamed in real time. Trades settle on <a href="${deployment.explorerUrl}/address/${deployment.exchange}" target="_blank" rel="noopener">MegaETH testnet</a> with test USDC. Need gas? <a href="${deployment.faucetUrl}" target="_blank" rel="noopener">MegaETH faucet</a>. No real money.';
</script>
</body>
</html>
`;
writeFileSync(new URL("index.html", outDir), page);
console.log(`wrote docs/index.html (${(page.length / 1024).toFixed(1)} KB) for chain ${deployment.chainId}, exchange ${deployment.exchange}`);
