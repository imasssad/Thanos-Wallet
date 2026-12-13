/**
 * Token prices — shared by every client.
 *
 * Ignite is the price. For any symbol Ignite trades, its live book decides
 * the number and nothing else gets a vote: no typed-in constant, no
 * placeholder, no CoinGecko listing. That replaces what used to be here —
 * LITHO fixed at 8.82, LAX at its 1.0001 peg, and a few ecosystem tokens
 * borrowing a CoinGecko id — all of which Ignite now quotes live, several
 * of them a long way from those numbers.
 *
 * Order of resolution:
 *  1. Ignite (`swaps/ignite-pricing.ts`) — authoritative wherever it has a
 *     market. Today that is LAX, LITHO, JOT, FGPT, MUSA, IMAGE, TUA, COLLE,
 *     HEX, ONE, XRP and the USDT/USDC anchors, but the list is whatever the
 *     venue lists at the moment of the call, not a table in this file.
 *  2. CoinGecko — only for symbols Ignite does NOT trade (BTC, ETH, BNB,
 *     SOL, ATOM, POL, AVAX, LitBTC). Never an override, never a fallback
 *     for an Ignite-listed symbol.
 *
 * When Ignite cannot be reached, the last prices it gave are served for up
 * to `STALE_LIMIT_MS`, and after that the symbol is absent so the UI can
 * render "—". A substitute price from another venue would be a different
 * market's number wearing Ignite's label, which is the thing this module
 * exists to stop.
 *
 * Returns only the prices it knows. A symbol with neither an Ignite market
 * nor a CoinGecko listing is simply absent; callers merge in their own
 * token-table default for those. Cached 60s in memory.
 */

import {
  fetchIgniteUsdPrices, igniteUsdMap, igniteUsdPrices, type IgnitePrices,
} from '../swaps/ignite-pricing';

/**
 * The symbols Ignite is known to trade, observed on its live tickers
 * (2026-12-10). This list never supplies a price — it only stops another
 * feed from supplying one: if Ignite is unreachable on a cold start, these
 * render "—" instead of quietly showing CoinGecko's number for a market
 * the wallet no longer prices from. The set is widened at runtime by
 * whatever the last successful ticker fetch actually listed, so a newly
 * listed asset is covered without a release.
 */
export const IGNITE_PRICED_SYMBOLS: readonly string[] = [
  'LAX', 'LITHO', 'JOT', 'FGPT', 'MUSA', 'IMAGE', 'TUA', 'COLLE', 'HEX', 'ONE', 'XRP',
  'USDT', 'USDC',
];

/**
 * Retired. Prices are never hard-coded now — LITHO (was 8.82) and LAX (was
 * its 1.0001 peg) both come from Ignite's book. Kept as an empty export so
 * the clients that re-export it keep compiling; remove once they stop.
 *
 * @deprecated Ignite prices these. Nothing belongs in here.
 */
export const HARD_PRICES: Record<string, number> = {};

/**
 * Retired alongside HARD_PRICES. JOT used to sit here (and still sits at
 * 0.50 in the backend's own copy); Ignite trades it, so it is priced.
 *
 * @deprecated Nothing belongs in here either.
 */
export const PLACEHOLDER_PRICES: Record<string, number> = {};

/** Symbol → CoinGecko coin id, for the assets Ignite does not list. A
 *  symbol Ignite trades is priced by Ignite even if it appears here. */
export const COINGECKO_IDS: Record<string, string> = {
  LitBTC: 'bitcoin',
  // NOTE: no FGPT mapping — FGPT's on-chain name is "FurGPT" but the
  // CoinGecko id 'furgpt' no longer exists (verified 2026-06-12). Ignite
  // trades FGPT_LAX, so it is priced from the book now.
  IMAGE:  'imagen-ai',  // Imagen Network — id from the Ignite team, verified live 2026-06-12
  COLLE:  'colle-ai',   // probably 404s today — falls back to caller default
  MUSA:   'mansa-ai',   // Mansa AI ($MUSA) — CoinGecko search-confirmed 2026-06-17
  SOL:    'solana',
  BTC:    'bitcoin',
  ATOM:   'cosmos',
  // ─── EVM native coins ───────────────────────────────────────────
  ETH:    'ethereum',
  BNB:    'binancecoin',
  POL:    'matic-network',
  MATIC:  'matic-network',
  AVAX:   'avalanche-2',
  // ─── EVM stablecoins ────────────────────────────────────────────
  USDT:   'tether',
  USDC:   'usd-coin',
};

const CACHE_TTL_MS = 60_000;
/** How long the last prices Ignite gave stay usable when it cannot be
 *  reached. Beyond this the symbol goes absent rather than stale. */
const STALE_LIMIT_MS = 10 * 60_000;

let cache: { at: number; prices: Record<string, number> } | null = null;

/* ─── Where to read Ignite from ──────────────────────────────────────────
   Ignite's market-data endpoints send no `access-control-allow-origin`, so
   a web page cannot read them directly and goes through this app's own
   proxy (`/ignite/v1/market-data/*`). The desktop app rewrites the headers
   in its main process, the extension has host permissions, and React
   Native has no CORS at all — all three call the venue directly, which is
   the default here. Web calls `configureIgnitePrices('/ignite')` once at
   startup. */
let igniteApiBase: string | undefined;

/** Point the price source at a different base URL — a same-origin proxy
 *  path, for a browser that cannot read Ignite directly. */
export function configureIgnitePrices(apiBase: string): void {
  igniteApiBase = apiBase;
}

/** The base the next price fetch will use, mostly for diagnostics. */
export function ignitePriceBase(): string | undefined {
  return igniteApiBase;
}

/** Last prices Ignite served, kept so a blip does not blank the wallet. */
let lastIgnite: { at: number; prices: IgnitePrices } | null = null;

/** Symbols Ignite has been seen to trade: the floor list plus anything the
 *  last successful fetch listed. Membership withholds other feeds. */
const igniteOwned = new Set<string>(IGNITE_PRICED_SYMBOLS);

/**
 * Ignite's live prices, or the last set it gave if it is unreachable and
 * that set is younger than `STALE_LIMIT_MS`. Never throws, and never
 * returns a price that did not come from Ignite.
 *
 * A failure still answers with the dollar anchors: USDT and USDC are a
 * dollar by Ignite's own accounting, not by a trade, so they need no
 * network call and a venue outage should not blank a stablecoin balance.
 */
async function ignitePrices(): Promise<IgnitePrices> {
  try {
    // `rescue` names the symbols worth opening a resting book for when a
    // market went 24h without a fill and so vanished from the tickers —
    // the wallet's own Ignite-priced assets, plus whatever a previous
    // fetch saw listed. Without it, one quiet day blanks most of the
    // wallet: it took LAX (and the eight tokens quoted against it) on
    // 2026-12-13, and LITHO an hour later.
    const prices = await fetchIgniteUsdPrices({
      ...(igniteApiBase ? { apiBase: igniteApiBase } : {}),
      rescue: [...igniteOwned],
    });
    if (Object.keys(prices).length > 0) {
      lastIgnite = { at: Date.now(), prices };
      for (const sym of Object.keys(prices)) igniteOwned.add(sym);
    }
    return prices;
  } catch {
    if (lastIgnite && Date.now() - lastIgnite.at < STALE_LIMIT_MS) return lastIgnite.prices;
    return igniteUsdPrices([]);
  }
}

/** The CoinGecko ids worth asking for: the symbols Ignite does not own.
 *  A symbol Ignite trades is excluded whether or not this call reached the
 *  venue — an outage is not a licence to show another market's price. */
function coingeckoGaps(priced: IgnitePrices): Array<[string, string]> {
  return Object.entries(COINGECKO_IDS)
    .filter(([sym]) => !(sym in priced) && !igniteOwned.has(sym));
}

/**
 * Latest USD prices for every symbol this module can price — Ignite's
 * markets first, CoinGecko for the rest. Cached for 60s. Network failure
 * on either side is swallowed: you get whatever could be read.
 */
export async function fetchEcosystemPrices(): Promise<Record<string, number>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return { ...cache.prices };
  }

  const fromIgnite = await ignitePrices();
  const prices: Record<string, number> = igniteUsdMap(fromIgnite);

  const toFetch = coingeckoGaps(fromIgnite);
  if (toFetch.length > 0) {
    try {
      const ids = toFetch.map(([, id]) => id).join(',');
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd`;
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) {
        const data = (await res.json()) as Record<string, { usd?: number }>;
        for (const [sym, cgId] of toFetch) {
          const p = data[cgId]?.usd;
          if (typeof p === 'number') prices[sym] = p;
        }
      }
    } catch {
      // Network failure — return the Ignite prices on their own.
    }
  }

  cache = { at: Date.now(), prices };
  return { ...prices };
}

/** A snapshot of price + 24h change for one symbol. `chg24h` is `null`
 *  when we don't have a real source for it. Callers should render
 *  `chg24h === null` as a "—" placeholder, NEVER as 0% — rendering 0%
 *  reads as "this asset didn't move," which is a lie. */
export interface PriceQuote {
  /** USD price. From Ignite where Ignite has a market, else CoinGecko. */
  usd: number;
  /** 24h price change as a signed percent (e.g. -3.42 = -3.42%). `null`
   *  for anything Ignite prices — Ignite publishes high and low but no
   *  open, so there is no honest 24h figure to show — and for any symbol
   *  CoinGecko doesn't list. Never inferred. */
  chg24h: number | null;
  /** 7d price change. Same null semantics. */
  chg7d: number | null;
  /** Market cap (USD). `null` for Ignite-priced symbols (no supply data on
   *  the venue) and for symbols with no CoinGecko feed. */
  marketCap?: number | null;
  /** 24h trading volume (USD). For an Ignite-priced symbol this is that
   *  market's own volume, which is often small — it is the real depth
   *  behind the price, not a global figure. */
  volume?: number | null;
  /** Coin logo URL from CoinGecko's CDN. A logo is not a price, so it is
   *  still used for Ignite-priced symbols that happen to have a listing. */
  image?: string | null;
}

let quoteCache: { at: number; quotes: Record<string, PriceQuote> } | null = null;

/**
 * Latest USD price + 24h/7d change per symbol.
 *
 * Ignite-priced symbols carry `usd` and that market's `volume`, with
 * `chg24h`, `chg7d` and `marketCap` null: the venue publishes no open and
 * no supply, and a figure from another market would not describe this
 * price. Symbols Ignite does not trade get the full CoinGecko row. Same
 * 60s cache as `fetchEcosystemPrices`, separate cache slot.
 */
export async function fetchPriceQuotes(): Promise<Record<string, PriceQuote>> {
  if (quoteCache && Date.now() - quoteCache.at < CACHE_TTL_MS) {
    return { ...quoteCache.quotes };
  }

  const quotes: Record<string, PriceQuote> = {};

  // 1. Ignite's markets. No change figure exists for these; see above.
  const fromIgnite = await ignitePrices();
  for (const [sym, price] of Object.entries(fromIgnite)) {
    quotes[sym] = {
      usd: price.usd, chg24h: null, chg7d: null,
      marketCap: null, volume: price.volumeUsd ?? null,
    };
  }

  /* 2. CoinGecko. Every mapped id is requested, but what comes back is
        used two different ways: a symbol Ignite does not trade takes the
        whole row, while an Ignite-priced symbol takes only the logo — a
        logo is artwork, not a price, and dropping it would blank icons
        that work today. The row's own price is discarded for those. */
  const toFetch = Object.entries(COINGECKO_IDS);
  if (toFetch.length > 0) {
    try {
      const ids = Array.from(new Set(toFetch.map(([, id]) => id))).join(',');
      const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids)}&price_change_percentage=24h,7d`;
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) {
        const data = (await res.json()) as Array<{
          id: string;
          current_price?: number;
          price_change_percentage_24h?: number;
          price_change_percentage_7d_in_currency?: number;
          market_cap?: number;
          total_volume?: number;
          image?: string;
        }>;
        const byId = new Map(data.map((r) => [r.id, r]));
        for (const [sym, cgId] of toFetch) {
          const row = byId.get(cgId);
          if (!row) continue;

          const priced = quotes[sym];
          if (sym in fromIgnite || igniteOwned.has(sym)) {
            /* Ignite's number stands; take the artwork and nothing else.
               `igniteOwned` covers the case where Ignite is unreachable:
               the symbol stays unpriced rather than picking up this row. */
            if (priced && typeof row.image === 'string') priced.image = row.image;
            continue;
          }

          if (typeof row.current_price === 'number') {
            quotes[sym] = {
              usd:    row.current_price,
              chg24h: typeof row.price_change_percentage_24h === 'number'
                ? +row.price_change_percentage_24h.toFixed(2) : null,
              chg7d:  typeof row.price_change_percentage_7d_in_currency === 'number'
                ? +row.price_change_percentage_7d_in_currency.toFixed(2) : null,
              marketCap: typeof row.market_cap   === 'number' ? row.market_cap   : null,
              volume:    typeof row.total_volume === 'number' ? row.total_volume : null,
              image:     typeof row.image === 'string' ? row.image : null,
            };
          }
        }
      }
    } catch {
      // Network failure — return the Ignite quotes on their own.
    }
  }

  quoteCache = { at: Date.now(), quotes };
  return { ...quotes };
}
