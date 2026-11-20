// Kalshi adapter — public Trade API v2 market data (no auth needed for reads). Docs: https://docs.kalshi.com
// Kalshi lists one binary market per team ("Tampa Bay wins?"), grouped under an event. For two-team
// games we merge the pair into one market and combine both order books:
//   bid(A) = max(bid A, 1 - ask B)     ask(A) = min(ask A, 1 - bid B)
// Soccer events (team / Tie / team) stay as separate binary markets.
// For tick-level data use the authenticated WebSocket (channel "ticker") instead of polling.
import { gameMs } from "./leagues.mjs";

const BASE = process.env.KALSHI_API_URL || "https://api.elections.kalshi.com/trade-api/v2";
const SERIES = (process.env.KALSHI_SERIES || "KXNBAGAME,KXNFLGAME,KXNHLGAME,KXMLBGAME,KXNCAAFGAME,KXNCAAMBGAME,KXEPLGAME").split(",");
const LOOKAHEAD_H = Number(process.env.KALSHI_LOOKAHEAD_HOURS || 36);
const LEAGUE = (s) => s.replace(/^KX/, "").replace(/GAME$/, "");

const d = (v) => (v == null || v === "" ? null : Number(v));
const r4 = (v) => (v == null ? null : Math.round(v * 1e4) / 1e4);
// Newer API: *_dollars strings; older: integer cents.
const px = (m, k) => (m[`${k}_dollars`] != null ? d(m[`${k}_dollars`]) : m[k] != null ? m[k] / 100 : null);
const vol = (m) => d(m.volume_24h_fp) ?? d(m.volume_24h) ?? 0;

// Markets we've shown that later drop out of status=open: look up their result for resolution.
const tracked = new Map(); // ticker -> normalised market
async function lookupResults(openTickers, signal) {
  const out = [];
  const gone = [...tracked.keys()].filter((t) => !openTickers.has(t)).slice(0, 10);
  for (const t of gone) {
    try {
      const res = await fetch(`${BASE}/markets/${t}`, { signal });
      if (!res.ok) continue;
      const { market } = await res.json();
      const prev = tracked.get(t);
      if (market?.result === "yes" || market?.result === "no") {
        out.push({ ...prev, resolved: true, result: market.result, live: false });
      }
      if (["settled", "finalized", "determined"].includes(market?.status) || market?.result) tracked.delete(t);
    } catch { /* retry next poll */ }
  }
  return out;
}

function eventTitle(eventTicker, a, b) {
  // KXNFLGAME-26NOV30CARTB → "CARTB": the first code listed is the away team.
  const code = (eventTicker.split("-")[1] || "").slice(7);
  const suf = (m) => m.ticker.split("-").pop();
  const [away, home] = code.startsWith(suf(b)) ? [b, a] : [a, b];
  return { title: `${away.yes_sub_title} @ ${home.yes_sub_title}`, away, home };
}

// Kalshi rate-limits public reads, so series are refreshed on a rotation: each poll fetches at most
// MAX_PER_POLL series that are due, keeps every series' last good snapshot, and backs a series off
// exponentially on HTTP 429.
const REFRESH_MS = Number(process.env.KALSHI_REFRESH_MS || 6000);
const MAX_PER_POLL = Number(process.env.KALSHI_SERIES_PER_POLL || 3);
const seriesState = new Map(); // series -> { markets, nextAt, backoff }

async function fetchSeries(series, signal) {
  const markets = [];
  let cursor = "";
  do {
    const url = `${BASE}/markets?series_ticker=${series}&status=open&limit=200${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await fetch(url, { signal, headers: { accept: "application/json" } });
    if (!res.ok) throw Object.assign(new Error(`kalshi ${series}: HTTP ${res.status}`), { status: res.status });
    const body = await res.json();
    for (const m of body.markets || []) markets.push({ ...m, _series: series });
    cursor = body.cursor || "";
  } while (cursor);
  return markets;
}

export async function fetchKalshi({ signal } = {}) {
  const t = Date.now();
  const due = SERIES.filter((s) => (seriesState.get(s)?.nextAt ?? 0) <= t)
    .sort((a, b) => (seriesState.get(a)?.nextAt ?? 0) - (seriesState.get(b)?.nextAt ?? 0))
    .slice(0, MAX_PER_POLL);
  const errors = [];
  for (const series of due) {
    const st = seriesState.get(series) || { markets: [], nextAt: 0, backoff: REFRESH_MS };
    try {
      st.markets = await fetchSeries(series, signal);
      st.backoff = REFRESH_MS;
      st.nextAt = Date.now() + REFRESH_MS;
    } catch (e) {
      st.backoff = Math.min(st.backoff * 2, 120_000);
      st.nextAt = Date.now() + (e.status === 429 ? st.backoff : REFRESH_MS);
      errors.push(e.message);
    }
    seriesState.set(series, st);
  }
  const raw = [...seriesState.values()].flatMap((s) => s.markets);
  // Only report failure when nothing has ever loaded.
  if (!raw.length && errors.length) throw new Error(errors.join("; "));

  const now = Date.now();
  const horizon = now + LOOKAHEAD_H * 3600_000;
  const byEvent = new Map();
  for (const m of raw) {
    const list = byEvent.get(m.event_ticker) || [];
    list.push(m);
    byEvent.set(m.event_ticker, list);
  }

  const out = [];
  const openTickers = new Set();
  for (const [eventTicker, ms] of byEvent) {
    const league = LEAGUE(ms[0]._series);
    // expected_expiration_time ≈ when the game is expected to finish.
    const end = new Date(ms[0].expected_expiration_time || ms[0].close_time).getTime();
    const start = end - gameMs(league);
    if (start > horizon) continue;
    const live = now >= start && now <= end + 3600_000;
    const base = (m) => ({
      source: "kalshi", league,
      startTime: new Date(start).toISOString(),
      closeTime: new Date(end).toISOString(),
      live, resolved: false, result: null, indicative: null, liquidity: 0,
      url: `https://kalshi.com/markets/${ms[0]._series.toLowerCase()}/${eventTicker.toLowerCase()}`,
    });

    const teams = ms.filter((m) => m.yes_sub_title !== "Tie");
    if (ms.length === 2 && teams.length === 2) {
      const { title, away, home } = eventTitle(eventTicker, teams[0], teams[1]);
      const bA = px(away, "yes_bid"), aA = px(away, "yes_ask"), bH = px(home, "yes_bid"), aH = px(home, "yes_ask");
      const bid = Math.max(bA ?? 0, aH != null && aH > 0 ? 1 - aH : 0);
      const ask = Math.min(aA && aA > 0 ? aA : 1, bH != null ? 1 - bH : 1);
      const lastA = px(away, "last_price"), lastH = px(home, "last_price");
      const q = {
        ...base(away), ticker: away.ticker, title, question: `Will ${away.yes_sub_title} win?`,
        yesLabel: away.yes_sub_title, noLabel: home.yes_sub_title,
        bid: r4(bid) || null, ask: ask < 1 ? r4(ask) : null,
        last: lastA > 0 ? lastA : lastH > 0 ? r4(1 - lastH) : null,
        volume: vol(away) + vol(home),
      };
      out.push(q);
      openTickers.add(away.ticker);
      tracked.set(away.ticker, q);
    } else {
      for (const m of ms) {
        const last = px(m, "last_price");
        const q = {
          ...base(m), ticker: m.ticker,
          title: teams.map((x) => x.yes_sub_title).join(" vs "),
          question: m.title,
          yesLabel: m.yes_sub_title === "Tie" ? "Draw" : m.yes_sub_title,
          noLabel: m.yes_sub_title === "Tie" ? "No draw" : `Not ${m.yes_sub_title}`,
          bid: px(m, "yes_bid") || null, ask: px(m, "yes_ask") || null, last: last > 0 ? last : null,
          volume: vol(m),
        };
        out.push(q);
        openTickers.add(m.ticker);
        tracked.set(m.ticker, q);
      }
    }
  }
  out.push(...(await lookupResults(openTickers, signal)));
  return out;
}
