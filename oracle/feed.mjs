// Aggregates venue adapters into one normalised, continuously-updated market book.
import { EventEmitter } from "node:events";
import { id as keccakId } from "ethers";
import { fetchPolymarket } from "./adapters/polymarket.mjs";
import { PolyStream } from "./adapters/polymarket-ws.mjs";
import { fetchKalshi } from "./adapters/kalshi.mjs";
import { createSimulator } from "./adapters/simulator.mjs";

const MAX_SPREAD = Number(process.env.MAX_SPREAD || 0.12); // ignore mids from books wider than this
const HISTORY = 1800;

/** Fair YES price from a venue quote: mid if the book is tight, else last trade, else indicative. */
export function fairPrice(q) {
  const p = rawFair(q);
  return p == null ? null : Math.round(p * 1e5) / 1e5;
}
function rawFair(q) {
  if (q.resolved && q.result) return q.result === "yes" ? 1 : 0;
  if (q.bid != null && q.ask != null && q.ask > 0 && q.ask - q.bid <= MAX_SPREAD) return (q.bid + q.ask) / 2;
  if (q.last != null && q.last > 0) return q.last;
  return q.indicative;
}

export class Feed extends EventEmitter {
  constructor({ sources, intervalMs = 2000, fallbackSim = true } = {}) {
    super();
    this.intervalMs = intervalMs;
    this.fallbackSim = fallbackSim;
    this.markets = new Map(); // marketId -> market
    this.history = new Map(); // marketId -> [[t, p], ...]
    this.status = {};
    this.adapters = {};
    for (const s of sources) {
      if (s === "polymarket") this.adapters.polymarket = fetchPolymarket;
      else if (s === "kalshi") this.adapters.kalshi = fetchKalshi;
      else if (s === "sim") this.adapters.sim = createSimulator();
    }
    // Polymarket's REST snapshot lags; the CLOB WebSocket gives tick-level bid/ask on top of it.
    this.tokenToMarket = new Map();
    if (this.adapters.polymarket && typeof WebSocket !== "undefined" && process.env.POLY_WS !== "0") {
      this.stream = new PolyStream((token, q) => this.#onTick(token, q), { log: console.warn });
    }
  }

  #record(m, prev) {
    const h = this.history.get(m.marketId) || [];
    if (!prev || prev.price !== m.price || Date.now() - (h.at(-1)?.[0] || 0) > 10_000) {
      h.push([Date.now(), m.price]);
      if (h.length > HISTORY) h.shift();
      this.history.set(m.marketId, h);
      return true;
    }
    return false;
  }

  #onTick(token, q) {
    const prev = this.markets.get(this.tokenToMarket.get(token));
    if (!prev || prev.resolved) return;
    const m = { ...prev, bid: q.bid ?? prev.bid, ask: q.ask ?? prev.ask, last: q.last ?? prev.last, updatedAt: Date.now(), streaming: true };
    const price = fairPrice(m);
    if (price == null || Number.isNaN(price)) return;
    m.price = price;
    this.markets.set(m.marketId, m);
    if (this.#record(m, prev)) this.emit("update", [m]);
  }

  start() {
    const tick = async () => {
      await this.poll();
      this.timer = setTimeout(tick, this.intervalMs);
    };
    tick();
  }

  stop() { clearTimeout(this.timer); }

  async poll() {
    const results = await Promise.allSettled(
      Object.entries(this.adapters).map(async ([name, fn]) => {
        const ctrl = AbortSignal.timeout(8000);
        return [name, await fn({ signal: ctrl })];
      }));
    const changed = [];
    let anyOk = false;
    results.forEach((r, i) => {
      const name = Object.keys(this.adapters)[i];
      if (r.status === "rejected") {
        if (this.status[name]?.ok !== false) console.warn(`[feed] ${name} failed: ${r.reason?.message || r.reason}`);
        this.status[name] = { ok: false, error: String(r.reason?.message || r.reason), at: Date.now() };
        return;
      }
      anyOk = true;
      const [, quotes] = r.value;
      this.status[name] = { ok: true, count: quotes.length, at: Date.now() };
      for (let q of quotes) {
        const live = q.yesToken && this.stream?.quotes.get(q.yesToken);
        if (live && !q.resolved) q = { ...q, bid: live.bid ?? q.bid, ask: live.ask ?? q.ask, last: live.last ?? q.last, streaming: true };
        const price = fairPrice(q);
        if (price == null || Number.isNaN(price)) continue;
        const marketId = keccakId(`${q.source}:${q.ticker}`);
        const prev = this.markets.get(marketId);
        const m = { ...q, marketId, price, updatedAt: Date.now() };
        this.markets.set(marketId, m);
        if (q.yesToken) this.tokenToMarket.set(q.yesToken, marketId);
        if (this.#record(m, prev)) changed.push(m);
      }
      if (name === "polymarket" && this.stream) this.stream.subscribe(quotes.filter((x) => !x.resolved).map((x) => x.yesToken));
    });

    // No live venue reachable → fall back to the simulator so the platform still runs.
    if (!anyOk && this.fallbackSim && !this.adapters.sim) {
      console.warn("[feed] no live venue reachable — falling back to simulated games (set FALLBACK_SIM=0 to disable)");
      this.adapters.sim = createSimulator();
    }
    if (changed.length) this.emit("update", changed);
  }

  list() {
    return [...this.markets.values()].sort((a, b) => Number(b.live) - Number(a.live) || (b.volume || 0) - (a.volume || 0));
  }
}
