/**
 * USD prices from Ignite's public book, for the scheduled price refresh.
 *
 * This mirrors packages/sdk-core/src/swaps/ignite-pricing.ts — the clients'
 * version — deliberately, because this service does not depend on the
 * workspace packages (same reason lib/symbol-map.ts duplicates the client
 * token map). Keep the two in step; the rules are small and stated here in
 * full.
 *
 * Ignite quotes in USDT, USDC and LAX. Its own daily-totals endpoint values
 * the first two at USD 1 ("Counts fills on public pairs quoted in LAX, USDC
 * or USDT, each valued at USD 1"), so those anchor the conversion and are
 * never re-derived from a market — USDT_LAX exists, and pricing USDT off
 * LAX off USDT is a circle. Everything else is one hop from an anchor:
 * LITHO_USDT gives LITHO directly, USDT_LAX inverted gives LAX, and the
 * LAX-quoted markets (JOT, FGPT, MUSA, IMAGE, TUA, COLLE, HEX, ONE, XRP)
 * come through LAX. Where two markets price one symbol, the deeper one in
 * USD volume wins.
 *
 * No 24h change is produced: Ignite publishes high and low per ticker but
 * no open, and /daily carries volume and fees only. The cache this worker
 * writes simply has no entry in `changeBySymbol` for an Ignite-priced
 * symbol, which the clients render as "—" rather than 0%.
 */

/** The public market-data host. No auth, and not geo-blocked, unlike the
 *  trading routes. */
const IGNITE_API_BASE = process.env.IGNITE_API_BASE ?? 'https://api.ignite.trade';

/** Worth a dollar by Ignite's own accounting; never priced from a market. */
export const IGNITE_USD_ANCHORS: Record<string, number> = { USDT: 1, USDC: 1 };

const BRIDGE_ASSET = 'LAX';

interface WireTicker {
  ticker_id?: unknown;
  base_currency?: unknown;
  target_currency?: unknown;
  last_price?: unknown;
  target_volume?: unknown;
}

interface WirePair {
  ticker_id?: unknown;
  base_currency?: unknown;
  target_currency?: unknown;
}

interface WireBook {
  ticker_id?: unknown;
  bids?: unknown;
  asks?: unknown;
}

/** A price read off a resting book rather than a trade — see the note on
 *  `fetchIgniteUsdPrices`. */
export interface BookMid {
  market: string;
  base: string;
  target: string;
  mid: number;
  oneSided: boolean;
}

export interface IgniteWorkerPrice {
  usd: number;
  /** The market it came from, or null for an anchor. */
  market: string | null;
  /** That market's rolling 24h volume in USD, when it can be worked out. */
  volumeUsd: number | null;
  /** True when the number is the mid of a resting book rather than a
   *  trade. A traded price always outranks one of these. */
  quoted?: boolean;
  /** Set only on a quoted price: just one side of the book had an order. */
  oneSided?: boolean;
}

function positive(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Pure half, so the arithmetic can be exercised without the network. */
export function igniteUsdPrices(
  tickers: readonly WireTicker[],
  books: readonly BookMid[] = [],
): Record<string, IgniteWorkerPrice> {
  const prices: Record<string, IgniteWorkerPrice> = {};
  for (const [symbol, usd] of Object.entries(IGNITE_USD_ANCHORS)) {
    prices[symbol] = { usd, market: null, volumeUsd: null };
  }

  const offer = (
    symbol: string | null, usd: number, market: string | null,
    quoteUsd: number | null, quoteVolume: unknown, direct: boolean,
  ) => {
    if (!symbol || symbol in IGNITE_USD_ANCHORS) return;
    if (!Number.isFinite(usd) || usd <= 0) return;

    const volume = positive(quoteVolume);
    const volumeUsd = volume !== null && quoteUsd !== null ? volume * quoteUsd : null;
    const held = prices[symbol];
    if (held) {
      // A traded price always beats one merely quoted on a book.
      if (!held.quoted) {
        const a = volumeUsd ?? -1;
        const b = held.volumeUsd ?? -1;
        if (a < b) return;
        // Equal depth: prefer a dollar-quoted market, then the lexically
        // first market id, so the answer never depends on serve order.
        if (a === b && !direct && (held.market ?? '') <= (market ?? '')) return;
      }
    }
    prices[symbol] = { usd, market, volumeUsd };
  };

  /** The same, for a price read off a resting book: never allowed to
   *  displace a traded price, and a two-sided book beats a one-sided one. */
  const offerBook = (symbol: string | null, usd: number, book: BookMid) => {
    if (!symbol || symbol in IGNITE_USD_ANCHORS) return;
    if (!Number.isFinite(usd) || usd <= 0) return;
    const held = prices[symbol];
    if (held) {
      if (!held.quoted) return;                                  // traded wins
      if (held.oneSided === book.oneSided
          && (held.market ?? '') <= book.market) return;         // lexical
      if (!held.oneSided && book.oneSided) return;               // two-sided wins
    }
    prices[symbol] = {
      usd, market: book.market, volumeUsd: null,
      quoted: true, oneSided: book.oneSided,
    };
  };

  // Pass 1 — markets against a dollar anchor. This is what prices LAX.
  for (const t of tickers) {
    const last = positive(t.last_price);
    if (last === null) continue;
    const base = text(t.base_currency);
    const target = text(t.target_currency);
    const market = text(t.ticker_id);

    if (target && target in IGNITE_USD_ANCHORS) {
      const quoteUsd = IGNITE_USD_ANCHORS[target];
      offer(base, last * quoteUsd, market, quoteUsd, t.target_volume, true);
    }
    if (base && base in IGNITE_USD_ANCHORS) {
      const baseUsd = IGNITE_USD_ANCHORS[base];
      offer(target, baseUsd / last, market, baseUsd, t.target_volume, true);
    }
  }

  // Pass 1b — the same from resting books, for the markets that went 24h
  // without a fill and so are absent from the tickers entirely.
  for (const b of books) {
    if (b.target in IGNITE_USD_ANCHORS) {
      offerBook(b.base, b.mid * IGNITE_USD_ANCHORS[b.target], b);
    }
    if (b.base in IGNITE_USD_ANCHORS) {
      offerBook(b.target, IGNITE_USD_ANCHORS[b.base] / b.mid, b);
    }
  }

  // Pass 2 — everything quoted in LAX, now that LAX has a price.
  const laxUsd = prices[BRIDGE_ASSET]?.usd ?? null;
  if (laxUsd !== null) {
    for (const t of tickers) {
      const last = positive(t.last_price);
      if (last === null) continue;
      const base = text(t.base_currency);
      const target = text(t.target_currency);
      const market = text(t.ticker_id);

      if (target === BRIDGE_ASSET) {
        offer(base, last * laxUsd, market, laxUsd, t.target_volume, false);
      } else if (base === BRIDGE_ASSET) {
        offer(target, laxUsd / last, market, null, t.target_volume, false);
      }
    }
    for (const b of books) {
      if (b.target === BRIDGE_ASSET) offerBook(b.base, b.mid * laxUsd, b);
      else if (b.base === BRIDGE_ASSET) offerBook(b.target, laxUsd / b.mid, b);
    }
  }

  return prices;
}

/** Best bid, best ask and their mid for one book, or null when neither
 *  side has an order. A crossed book is a venue bug, not a price. */
export function bookMid(body: WireBook, base: string, target: string): BookMid | null {
  const market = text(body.ticker_id);
  if (!market) return null;
  const side = (v: unknown): number | null => {
    if (!Array.isArray(v) || v.length === 0) return null;
    const level = v[0];
    return Array.isArray(level) ? positive(level[0]) : null;
  };
  const bid = side(body.bids);
  const ask = side(body.asks);
  if (bid === null && ask === null) return null;
  if (bid !== null && ask !== null && bid > ask) return null;
  const mid = bid !== null && ask !== null ? (bid + ask) / 2 : (bid ?? ask)!;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  return { market, base, target, mid, oneSided: bid === null || ask === null };
}

/** One GET against the public market-data API, as JSON. */
async function getJson(path: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${IGNITE_API_BASE}${path}`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ignite ${path} answered ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** How many quiet books one refresh will open — see the client's copy. */
const MAX_QUIET_BOOKS = 8;

/**
 * Fetch Ignite's tickers and price everything they can price. Throws on a
 * refusal, a timeout or a body that is not an array — the caller decides
 * what a failure means, and must not substitute another venue's number for
 * a symbol Ignite owns.
 *
 * `/tickers` lists only markets that traded in the last 24 hours, so a
 * quiet market vanishes from it and takes its symbol's price with it. On
 * 2026-12-13 that removed every dollar-quoted LAX market — blanking LAX
 * and the eight tokens quoted against it — and then LITHO an hour later,
 * while both books were still quoted. `rescue` names the symbols worth one
 * extra book read to avoid that; the bridge asset is always included,
 * since every other market is priced through it. Nothing is fetched beyond
 * the tickers when the tickers already priced them all.
 */
export async function fetchIgniteUsdPrices(
  timeoutMs = 10_000,
  rescue: readonly string[] = [],
): Promise<Record<string, IgniteWorkerPrice>> {
  const body: unknown = await getJson('/v1/market-data/tickers', timeoutMs);
  if (!Array.isArray(body)) throw new Error('Ignite tickers response was not an array');
  const tickers = body as WireTicker[];
  const priced = igniteUsdPrices(tickers);

  const wanted = [...new Set([BRIDGE_ASSET, ...rescue].map((s) => s.trim().toUpperCase()))];
  const missing = wanted.filter((symbol) => !priced[symbol]);
  if (missing.length === 0) return priced;

  const traded = new Set(tickers.map((t) => String(t.ticker_id ?? '').toUpperCase()));
  let quiet: { market: string; base: string; target: string }[];
  try {
    const pairsBody: unknown = await getJson('/v1/market-data/pairs', timeoutMs);
    if (!Array.isArray(pairsBody)) throw new Error('Ignite pairs response was not an array');
    quiet = (pairsBody as WirePair[])
      .map((p) => ({
        market: text(p.ticker_id) ?? '',
        base: text(p.base_currency) ?? '',
        target: text(p.target_currency) ?? '',
      }))
      .filter((p) => p.market && p.base && p.target)
      .filter((p) => p.base in IGNITE_USD_ANCHORS || p.target in IGNITE_USD_ANCHORS)
      .filter((p) => !traded.has(p.market.toUpperCase()))
      .filter((p) => missing.includes(p.base) || missing.includes(p.target))
      .sort((a, b) => {
        const bridge = (p: { base: string; target: string }) =>
          (p.base === BRIDGE_ASSET || p.target === BRIDGE_ASSET ? 0 : 1);
        return bridge(a) - bridge(b) || (a.market < b.market ? -1 : a.market > b.market ? 1 : 0);
      })
      .slice(0, MAX_QUIET_BOOKS);
  } catch {
    return priced;              // no pair list, nothing to rescue with
  }
  if (quiet.length === 0) return priced;

  const read = await Promise.all(quiet.map(async (p) => {
    try {
      const b: unknown = await getJson(
        `/v1/market-data/orderbook?ticker_id=${encodeURIComponent(p.market)}&depth=2`, timeoutMs,
      );
      if (!b || typeof b !== 'object') return null;
      return bookMid(b as WireBook, p.base, p.target);
    } catch { return null; }    // best-effort: one bad book prices nothing
  }));
  const mids = read.filter((b): b is BookMid => b !== null);
  return mids.length === 0 ? priced : igniteUsdPrices(tickers, mids);
}
