// Polymarket CLOB market WebSocket: tick-level best bid / ask / last trade for each token.
// Runs unchanged in the browser and in Node 22+ (global WebSocket).
//   const s = new PolyStream((tokenId, q) => ...); s.subscribe([tokenId, ...]);
// q = { bid, ask, last } (numbers or undefined), sent on every change.
const URL_ = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

export class PolyStream {
  constructor(onQuote, { url = URL_, log = () => {} } = {}) {
    this.onQuote = onQuote;
    this.url = url;
    this.log = log;
    this.tokens = new Set();
    this.quotes = new Map(); // tokenId -> { bid, ask, last, at }
    this.connected = false;
    this.messages = 0;
    this.retry = 500;
  }

  subscribe(ids) {
    const fresh = ids.filter((t) => t && !this.tokens.has(t));
    if (!fresh.length) return;
    fresh.forEach((t) => this.tokens.add(t));
    if (!this.ws) return this.#connect();
    // The market channel takes the full asset list on (re)subscribe; reconnect to add tokens.
    if (this.connected) { clearTimeout(this.resub); this.resub = setTimeout(() => this.ws?.close(), 250); }
  }

  #connect() {
    const ws = (this.ws = new WebSocket(this.url));
    ws.onopen = () => {
      this.connected = true; this.retry = 500;
      ws.send(JSON.stringify({ assets_ids: [...this.tokens], type: "market", custom_feature_enabled: true }));
      clearInterval(this.ping);
      this.ping = setInterval(() => ws.readyState === 1 && ws.send("PING"), 10_000);
    };
    ws.onmessage = (e) => {
      const s = String(e.data);
      if (s === "PONG" || s[0] !== "[" && s[0] !== "{") return;
      let msg; try { msg = JSON.parse(s); } catch { return; }
      for (const ev of Array.isArray(msg) ? msg : [msg]) this.#handle(ev);
    };
    ws.onclose = () => {
      this.connected = false; clearInterval(this.ping);
      if (this.ws !== ws) return;
      this.ws = null;
      setTimeout(() => this.#connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 10_000);
    };
    ws.onerror = () => { this.log("[polyws] socket error"); };
  }

  #set(id, patch) {
    if (!this.tokens.has(id)) return;
    const q = this.quotes.get(id) || {};
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v == null || Number.isNaN(v) || q[k] === v) continue;
      q[k] = v; changed = true;
    }
    q.at = Date.now();
    this.quotes.set(id, q);
    if (changed) this.onQuote(id, q);
  }

  #handle(ev) {
    this.messages++;
    const n = (v) => (v == null || v === "" ? undefined : Number(v));
    switch (ev.event_type) {
      case "book": {
        const bids = (ev.bids || []).map((l) => Number(l.price));
        const asks = (ev.asks || []).map((l) => Number(l.price));
        this.#set(ev.asset_id, { bid: bids.length ? Math.max(...bids) : undefined, ask: asks.length ? Math.min(...asks) : undefined, last: n(ev.last_trade_price) });
        break;
      }
      case "price_change":
        for (const c of ev.price_changes || []) this.#set(c.asset_id, { bid: n(c.best_bid), ask: n(c.best_ask) });
        break;
      case "best_bid_ask":
        this.#set(ev.asset_id, { bid: n(ev.best_bid), ask: n(ev.best_ask) });
        break;
      case "last_trade_price":
        this.#set(ev.asset_id, { last: n(ev.price) });
        break;
    }
  }
}
