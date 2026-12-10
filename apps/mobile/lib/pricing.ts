/**
 * Token pricing for the mobile app.
 *
 * A detached copy of @thanos/sdk-core's tokens/pricing.ts — kept local
 * because EAS Cloud builds can't resolve workspace packages (same as
 * api-client.ts / indexer.ts). The Ignite half is not copied by hand:
 * lib/swaps/ignite-pricing.ts is synced from the package by
 * scripts/sync-swap-core.mjs, and CI fails if it drifts.
 *
 * Ignite is the price. For any symbol Ignite trades, its live book decides
 * the number and nothing else gets a vote — no typed-in constant (LITHO was
 * 8.82 here), no placeholder, no CoinGecko listing. CoinGecko is left with
 * the assets Ignite does not list. When Ignite cannot be reached the last
 * prices it gave are served for up to STALE_LIMIT_MS, and after that the
 * symbol is absent so the UI renders "—" rather than another venue's
 * number wearing Ignite's label.
 *
 * React Native has no CORS, so this reads api.ignite.trade directly.
 */
import {
  fetchIgniteUsdPrices, igniteUsdMap, igniteUsdPrices, type IgnitePrices,
} from './swaps/ignite-pricing';

/** Retired — Ignite prices LITHO and LAX now. Kept empty for callers that
 *  still import it. */
export const HARD_PRICES: Record<string, number> = {};

/** Retired alongside HARD_PRICES. */
export const PLACEHOLDER_PRICES: Record<string, number> = {};

/**
 * Symbols Ignite is known to trade, observed live on 2026-12-10. This
 * never supplies a price; it only stops CoinGecko supplying one when
 * Ignite is unreachable on a cold start. Widened at runtime by whatever
 * the last successful ticker fetch listed.
 */
export const IGNITE_PRICED_SYMBOLS: readonly string[] = [
  'LAX', 'LITHO', 'JOT', 'FGPT', 'MUSA', 'IMAGE', 'TUA', 'COLLE', 'HEX', 'ONE', 'XRP',
  'USDT', 'USDC',
];

export const COINGECKO_IDS: Record<string, string> = {
  LitBTC: 'bitcoin',
  // No FGPT mapping — the CoinGecko id 'furgpt' no longer exists. Ignite
  // trades FGPT_LAX, so it is priced from the book now.
  IMAGE:  'imagen-ai',
  COLLE:  'colle-ai',
  AGII:   'agii',       // AGII — CoinGecko-confirmed 2026-07-15

  MUSA:   'mansa-ai',   // Mansa AI ($MUSA) — CoinGecko search-confirmed 2026-06-17
  SOL:    'solana',
  BTC:    'bitcoin',
  ATOM:   'cosmos',
  ETH:    'ethereum',
  BNB:    'binancecoin',
  POL:    'matic-network',
  MATIC:  'matic-network',
  AVAX:   'avalanche-2',
  USDT:   'tether',
  USDC:   'usd-coin',
};

const CACHE_TTL_MS = 60_000;
/** How long the last prices Ignite gave stay usable when it is down. */
const STALE_LIMIT_MS = 10 * 60_000;
/** Same hard bound the CoinGecko call has had since the "stuck home" fix:
 *  the portfolio load awaits prices inside a Promise.all, so no price
 *  request may hang the screen. */
const FETCH_TIMEOUT_MS = 6_000;

let cache: { at: number; prices: Record<string, number> } | null = null;
let lastIgnite: { at: number; prices: IgnitePrices } | null = null;
const igniteOwned = new Set<string>(IGNITE_PRICED_SYMBOLS);

/** fetch with the app's hard timeout, so a silent endpoint cannot stall
 *  the home screen. */
async function timedFetch(url: string): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  return fetch(url, { headers: { accept: 'application/json' }, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

/**
 * Ignite's live prices, or the last set it gave if it is unreachable and
 * that set is younger than STALE_LIMIT_MS. Never throws, and never returns
 * a price that did not come from Ignite.
 *
 * A failure still answers with the dollar anchors: USDT and USDC are a
 * dollar by Ignite's own accounting rather than by a trade, so a venue
 * outage should not blank a stablecoin balance.
 */
async function ignitePrices(): Promise<IgnitePrices> {
  try {
    // The shared fetch bounds itself; give it the app's tighter budget.
    const prices = await fetchIgniteUsdPrices({ timeoutMs: FETCH_TIMEOUT_MS });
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

/** The CoinGecko ids worth asking for: the symbols Ignite does not own. An
 *  outage is not a licence to show another market's price. */
function coingeckoGaps(priced: IgnitePrices): Array<[string, string]> {
  return Object.entries(COINGECKO_IDS)
    .filter(([sym]) => !(sym in priced) && !igniteOwned.has(sym));
}

/**
 * Latest USD prices — Ignite's markets first, CoinGecko for the assets it
 * does not list. Cached 60s. Failure on either side is swallowed; a symbol
 * with no price is simply absent.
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
      const res = await timedFetch(url);
      if (res.ok) {
        const data = (await res.json()) as Record<string, { usd?: number }>;
        for (const [sym, cgId] of toFetch) {
          const p = data[cgId]?.usd;
          if (typeof p === 'number') prices[sym] = p;
        }
      }
    } catch {
      // Network failure or timeout — Ignite's prices on their own.
    }
  }

  cache = { at: Date.now(), prices };
  return { ...prices };
}

/* ─── Market quotes (price + 24h/7d % + cap + volume + logo) ─────────────── */

export interface MarketQuote {
  usd:       number;
  chg24h:    number | null;
  chg7d:     number | null;
  marketCap: number | null;
  volume:    number | null;
  image:     string | null;
}

let mqCache: { at: number; quotes: Record<string, MarketQuote> } | null = null;

/**
 * Full market data for the Market screen.
 *
 * Ignite-priced symbols carry `usd` and that market's own `volume`, with
 * change and cap null — Ignite publishes high and low but no open, and no
 * supply, so there is no honest figure to show and the UI renders "—"
 * rather than 0%. Symbols Ignite does not list get the full CoinGecko row;
 * one that Ignite does price keeps only the logo from it, because artwork
 * is not a price. 60s cache.
 */
export async function fetchMarketQuotes(): Promise<Record<string, MarketQuote>> {
  if (mqCache && Date.now() - mqCache.at < CACHE_TTL_MS) return { ...mqCache.quotes };

  const quotes: Record<string, MarketQuote> = {};

  const fromIgnite = await ignitePrices();
  for (const [sym, price] of Object.entries(fromIgnite)) {
    quotes[sym] = {
      usd: price.usd, chg24h: null, chg7d: null,
      marketCap: null, volume: price.volumeUsd ?? null, image: null,
    };
  }

  const toFetch = Object.entries(COINGECKO_IDS);
  if (toFetch.length > 0) {
    try {
      const ids = Array.from(new Set(toFetch.map(([, id]) => id))).join(',');
      const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids)}&price_change_percentage=24h,7d`;
      const res = await timedFetch(url);
      if (res.ok) {
        const data = (await res.json()) as Array<{
          id: string; current_price?: number;
          price_change_percentage_24h?: number;
          price_change_percentage_7d_in_currency?: number;
          market_cap?: number; total_volume?: number; image?: string;
        }>;
        const byId = new Map(data.map((r) => [r.id, r]));
        for (const [sym, cgId] of toFetch) {
          const r = byId.get(cgId);
          if (!r) continue;

          const priced = quotes[sym];
          if (sym in fromIgnite || igniteOwned.has(sym)) {
            // Ignite's number stands; take the artwork and nothing else.
            if (priced && typeof r.image === 'string') priced.image = r.image;
            continue;
          }

          if (typeof r.current_price === 'number') {
            quotes[sym] = {
              usd:       r.current_price,
              chg24h:    typeof r.price_change_percentage_24h === 'number' ? +r.price_change_percentage_24h.toFixed(2) : null,
              chg7d:     typeof r.price_change_percentage_7d_in_currency === 'number' ? +r.price_change_percentage_7d_in_currency.toFixed(2) : null,
              marketCap: typeof r.market_cap   === 'number' ? r.market_cap   : null,
              volume:    typeof r.total_volume === 'number' ? r.total_volume : null,
              image:     typeof r.image === 'string' ? r.image : null,
            };
          }
        }
      }
    } catch {
      // Network failure or timeout — Ignite's quotes on their own.
    }
  }

  mqCache = { at: Date.now(), quotes };
  return { ...quotes };
}
