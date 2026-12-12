// Copied from packages/sdk-core/src/swaps/ignite-pricing.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * USD prices from Ignite's own book — the wallet's single price source for
 * every asset Ignite trades.
 *
 * Until now LITHO was a number typed into the source (8.82), LAX was its
 * contractual peg (1.0001), JOT was a placeholder on the backend (0.50),
 * and a handful of ecosystem tokens borrowed a CoinGecko listing. Ignite
 * trades all of them, live, so none of that is needed: for any symbol
 * Ignite prices, Ignite is the price, and nothing else gets a vote.
 *
 * How a symbol gets a USD number
 * ------------------------------
 * Ignite quotes in three assets: USDT, USDC and LAX. Its own daily-totals
 * endpoint values the first two at USD 1 ("Counts fills on public pairs
 * quoted in LAX, USDC or USDT, each valued at USD 1" —
 * docs/integrations/IGNITE-market-data-openapi.json), so they anchor the
 * conversion and are never re-derived from a market: USDT_LAX exists, and
 * pricing USDT off LAX off USDT is a circle.
 *
 * Everything else is one hop from an anchor:
 *   LITHO_USDT 6.79728      → LITHO = 6.79728 USD
 *   USDT_LAX   0.999900…    → LAX   = 1 / 0.999900… = 1.0001 USD
 *   JOT_LAX    0.0994371…   → JOT   = 0.0994371… × LAX
 *
 * Two markets can price the same symbol (LITHO has both LITHO_USDT and
 * LITHO_USDC). The deeper market wins, measured in USD traded over the
 * ticker's rolling 24 hours, because that is the price more people actually
 * paid; ties go to the market quoted directly in a dollar stablecoin, then
 * to the lexically first ticker id so the answer never depends on the order
 * the API happened to serve.
 *
 * What this does not invent
 * -------------------------
 * There is no 24h change here. The public tickers route carries `high` and
 * `low` but no open, and /daily is volume and fees only. Ignite does
 * publish `change24h`, on `GET /v1/markets` — but that route is
 * region-checked (their note, 2026-12-11), so a price module that used it
 * would show a change to some users and not others, and show none at all
 * wherever trading is blocked. Prices must work everywhere, so the change
 * stays with the trading screens that already read markets, and a missing
 * change renders as "—" rather than 0%.
 *
 * A market with no trade in the last 24 hours is not in the tickers list at
 * all (their note, same day) — which is why an asset can have a price one
 * minute and none the next, as XRP did while this was built. That is
 * reported honestly as "no price" rather than papered over: the mark price
 * that would cover it lives on the same region-checked route.
 *
 * A thin book is still a real price, but it is worth knowing how thin: each
 * price carries the market it came from and that market's USD volume, so a
 * caller that wants to qualify the number can.
 */

import { fetchIgniteTickers, type IgniteRequestOptions, type IgniteTicker } from './ignite-market-data';

/**
 * The assets Ignite quotes in that are worth one dollar by its own
 * accounting. These are never priced from a market — see the header.
 */
export const IGNITE_USD_ANCHORS: Readonly<Record<string, number>> = Object.freeze({
  USDT: 1,
  USDC: 1,
});

/** The asset every non-stablecoin market on Ignite is quoted against. */
export const IGNITE_BRIDGE_ASSET = 'LAX';

/** One symbol's USD price, and where it came from. */
export interface IgnitePrice {
  /** Ticker symbol, exactly as Ignite spells it (`LITHO`, `LAX`, `FGPT`). */
  readonly symbol: string;
  /** USD price. Always finite and above zero. */
  readonly usd: number;
  /** The market this came from — `null` for an anchor, which is priced by
   *  definition rather than by a trade. */
  readonly market: string | null;
  /** How the number was reached: `anchor` (USD 1 by Ignite's accounting),
   *  `direct` (quoted in USDT or USDC), `bridged` (quoted in LAX). */
  readonly via: 'anchor' | 'direct' | 'bridged';
  /** The market's rolling 24h volume in USD, when it can be worked out.
   *  Low volume does not make the price wrong, but it makes it thin. */
  readonly volumeUsd: number | null;
}

export type IgnitePrices = Readonly<Record<string, IgnitePrice>>;

/** A decimal string from the wire as a positive finite number, or null.
 *  Prices here feed display and fiat conversion, never an order, so a
 *  Number is the right type — amounts that must round-trip exactly keep
 *  using the fixed-18 BigInt path in ignite-market-data.ts. */
function positive(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Does `candidate` beat `held` for the same symbol? Deeper book first,
 *  then a dollar-quoted market, then the lexically first ticker id. */
function better(candidate: IgnitePrice, held: IgnitePrice | undefined): boolean {
  if (!held) return true;
  if (held.via === 'anchor') return false;

  const a = candidate.volumeUsd ?? -1;
  const b = held.volumeUsd ?? -1;
  if (a !== b) return a > b;

  if (candidate.via !== held.via) return candidate.via === 'direct';
  return (candidate.market ?? '') < (held.market ?? '');
}

/**
 * USD prices for every symbol the given tickers can price.
 *
 * Pure: hand it a ticker list and it answers. A ticker whose last price is
 * missing, zero or unparsable prices nothing — an empty book is not a price
 * of zero. A symbol Ignite does not trade is simply absent, and the caller
 * decides what to do about that.
 */
export function igniteUsdPrices(tickers: readonly IgniteTicker[]): IgnitePrices {
  const prices: Record<string, IgnitePrice> = {};

  for (const [symbol, usd] of Object.entries(IGNITE_USD_ANCHORS)) {
    prices[symbol] = { symbol, usd, market: null, via: 'anchor', volumeUsd: null };
  }

  const usdOf = (symbol: string): number | null => prices[symbol]?.usd ?? null;

  /** Volume in USD for a market, from the quote side, which is the side a
   *  USD figure can be read off directly. */
  const volumeUsd = (ticker: IgniteTicker, quoteUsd: number | null): number | null => {
    if (quoteUsd === null) return null;
    const quoteVolume = positive(ticker.targetVolume);
    return quoteVolume === null ? null : quoteVolume * quoteUsd;
  };

  const offer = (symbol: string, usd: number, ticker: IgniteTicker, via: 'direct' | 'bridged', quoteUsd: number | null) => {
    // An anchor is worth a dollar by definition; a market never overrides it.
    if (symbol in IGNITE_USD_ANCHORS) return;
    if (!Number.isFinite(usd) || usd <= 0) return;
    const candidate: IgnitePrice = {
      symbol, usd, market: ticker.tickerId, via, volumeUsd: volumeUsd(ticker, quoteUsd),
    };
    if (better(candidate, prices[symbol])) prices[symbol] = candidate;
  };

  /* Pass 1 — markets quoted in (or against) a dollar anchor. This is also
     what prices LAX: USDT_LAX says how much LAX one USDT buys. */
  for (const ticker of tickers) {
    const last = positive(ticker.lastPrice);
    if (last === null) continue;

    const baseAnchor = usdOf(ticker.base);
    const targetAnchor = usdOf(ticker.target);

    if (ticker.target in IGNITE_USD_ANCHORS && targetAnchor !== null) {
      // base priced in a dollar stablecoin: 1 base = last × quote.
      offer(ticker.base, last * targetAnchor, ticker, 'direct', targetAnchor);
    }
    if (ticker.base in IGNITE_USD_ANCHORS && baseAnchor !== null) {
      // the quote asset priced off a dollar base: 1 target = base / last.
      offer(ticker.target, baseAnchor / last, ticker, 'direct', baseAnchor);
    }
  }

  /* Pass 2 — everything quoted in LAX, now that LAX has a price. */
  const laxUsd = usdOf(IGNITE_BRIDGE_ASSET);
  if (laxUsd !== null) {
    for (const ticker of tickers) {
      const last = positive(ticker.lastPrice);
      if (last === null) continue;

      if (ticker.target === IGNITE_BRIDGE_ASSET) {
        offer(ticker.base, last * laxUsd, ticker, 'bridged', laxUsd);
      } else if (ticker.base === IGNITE_BRIDGE_ASSET) {
        offer(ticker.target, laxUsd / last, ticker, 'bridged', null);
      }
    }
  }

  return prices;
}

/** Just the numbers, for callers that hold a plain symbol → USD map. */
export function igniteUsdMap(prices: IgnitePrices): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [symbol, price] of Object.entries(prices)) out[symbol] = price.usd;
  return out;
}

/**
 * Fetch Ignite's tickers and price everything they can price.
 *
 * Throws what `fetchIgniteTickers` throws (`IgniteUnavailable` for a
 * refusal or a network failure, `SwapResponseInvalid` for a shape we
 * cannot read). Callers that must keep rendering decide what a failure
 * means — see `tokens/pricing.ts`, which serves the last prices Ignite
 * gave rather than borrowing a number from somewhere else.
 */
export async function fetchIgniteUsdPrices(options: IgniteRequestOptions = {}): Promise<IgnitePrices> {
  return igniteUsdPrices(await fetchIgniteTickers(options));
}
