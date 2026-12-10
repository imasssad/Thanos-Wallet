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

export interface IgniteWorkerPrice {
  usd: number;
  /** The market it came from, or null for an anchor. */
  market: string | null;
  /** That market's rolling 24h volume in USD, when it can be worked out. */
  volumeUsd: number | null;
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
export function igniteUsdPrices(tickers: readonly WireTicker[]): Record<string, IgniteWorkerPrice> {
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
      const a = volumeUsd ?? -1;
      const b = held.volumeUsd ?? -1;
      if (a < b) return;
      // Equal depth: prefer a dollar-quoted market, then the lexically
      // first market id, so the answer never depends on serve order.
      if (a === b && !direct && (held.market ?? '') <= (market ?? '')) return;
    }
    prices[symbol] = { usd, market, volumeUsd };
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
  }

  return prices;
}

/**
 * Fetch Ignite's tickers and price everything they can price. Throws on a
 * refusal, a timeout or a body that is not an array — the caller decides
 * what a failure means, and must not substitute another venue's number for
 * a symbol Ignite owns.
 */
export async function fetchIgniteUsdPrices(timeoutMs = 10_000): Promise<Record<string, IgniteWorkerPrice>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${IGNITE_API_BASE}/v1/market-data/tickers`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ignite tickers answered ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) throw new Error('Ignite tickers response was not an array');
    return igniteUsdPrices(body as WireTicker[]);
  } finally {
    clearTimeout(timer);
  }
}
