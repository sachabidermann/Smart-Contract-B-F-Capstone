// Polymarket adapter — public Gamma API (no auth). Docs: https://docs.polymarket.com
// Discovers each league's series via /sports, then pulls live + upcoming game events and their
// moneyline markets. Events carry live score / period / clock, which the UI shows.
// For tick-level latency, subscribe to wss://ws-subscriptions-clob.polymarket.com/ws/market with the
// market's clobTokenIds instead of polling.
import { gameMs } from "./leagues.mjs";

const GAMMA = process.env.POLYMARKET_GAMMA_URL || "https://gamma-api.polymarket.com";
const SPORTS = (process.env.POLYMARKET_SPORTS || "nba,nfl,nhl,cfb,cbb,epl,mlb").split(",").map((s) => s.trim());
const LOOKAHEAD_H = Number(process.env.POLYMARKET_LOOKAHEAD_HOURS || 36);

const parse = (v, fallback) => { if (Array.isArray(v)) return v; try { return JSON.parse(v); } catch { return fallback; } };
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

let seriesCache = { at: 0, map: {} };
async function seriesIds(signal) {
  if (Date.now() - seriesCache.at < 3600_000 && Object.keys(seriesCache.map).length) return seriesCache.map;
  const res = await fetch(`${GAMMA}/sports`, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`polymarket /sports: HTTP ${res.status}`);
  const map = {};
  for (const s of await res.json()) if (SPORTS.includes(s.sport) && s.series) map[s.sport] = s.series;
  seriesCache = { at: Date.now(), map };
  return map;
}

export async function fetchPolymarket({ signal } = {}) {
  const series = await seriesIds(signal);
  const minEnd = new Date(Date.now() - 8 * 3600_000).toISOString();
  const horizon = Date.now() + LOOKAHEAD_H * 3600_000;
  const out = [];
  await Promise.all(Object.entries(series).map(async ([sport, id]) => {
    // limit ≤ 50: larger pages are only served gzip-compressed.
    const url = `${GAMMA}/events?series_id=${id}&closed=false&end_date_min=${minEnd}&order=startTime&ascending=true&limit=50`;
    const res = await fetch(url, { signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`polymarket ${sport}: HTTP ${res.status}`);
    const league = sport.toUpperCase();
    for (const ev of await res.json()) {
      const start = ev.startTime ? new Date(ev.startTime).getTime() : null;
      if (start && start > horizon) continue;
      for (const m of ev.markets || []) {
        if (m.sportsMarketType !== "moneyline") continue;
        const outcomes = parse(m.outcomes, []);
        if (outcomes.length !== 2) continue;
        const prices = parse(m.outcomePrices, []).map(Number);
        const yesNo = outcomes[0] === "Yes";
        // Two-team markets: YES = first team. Three-way soccer: each "Will X win?" market on its own.
        const team = yesNo ? (m.groupItemTitle || m.question) : outcomes[0];
        const resolved = Boolean(m.closed) && (prices[0] === 1 || prices[0] === 0);
        out.push({
          source: "polymarket",
          ticker: m.conditionId || m.id,
          yesToken: parse(m.clobTokenIds, [])[0] || null, // CLOB token for live order-book streaming
          league,
          title: ev.title,
          question: m.question,
          yesLabel: team,
          noLabel: yesNo ? `Not ${team}` : outcomes[1],
          bid: num(m.bestBid), ask: num(m.bestAsk), last: num(m.lastTradePrice),
          indicative: prices[0] ?? null,
          volume: num(m.volume24hr) ?? 0,
          liquidity: num(m.liquidityNum) ?? 0,
          startTime: ev.startTime || null,
          // Gamma's endDate is the scheduled start; estimate the final whistle for the trading cutoff.
          closeTime: start ? new Date(start + gameMs(league)).toISOString() : null,
          live: Boolean(ev.live) && !ev.ended,
          score: ev.score || null,
          period: ev.period || null,
          clock: ev.elapsed || null,
          resolved,
          result: resolved ? (prices[0] === 1 ? "yes" : "no") : null,
          url: ev.slug ? `https://polymarket.com/event/${ev.slug}` : null,
        });
      }
    }
  }));
  return out;
}
