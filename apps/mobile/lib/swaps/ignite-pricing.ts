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
 * minute and none the next, as XRP did while this was built. On 2026-12-13
 * that took out every dollar-quoted LAX market at once, and with LAX the
 * eight tokens quoted against it; LITHO followed an hour later. Ignite's
 * own answer, `markPrice`, lives on the region-checked /v1/markets, so it
 * cannot be the fix here.
 *
 * The books are still quoted, though, on the public market-data route. So
 * a symbol left unpriced by the tickers is looked for in the resting book
 * of its quiet market instead — see `IgniteBookMid` below. A quoted price
 * never displaces a traded one, and a symbol with neither is still
 * reported honestly as "no price" rather than papered over.
 *
 * A thin book is still a real price, but it is worth knowing how thin: each
 * price carries the market it came from and that market's USD volume, so a
 * caller that wants to qualify the number can.
 */

import {
  fetchIgniteOrderbook, fetchIgnitePairs, fetchIgniteTickers,
  type IgniteOrderbook, type IgnitePair, type IgniteRequestOptions, type IgniteTicker,
} from './ignite-market-data';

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
   *  `direct` (quoted in USDT or USDC), `bridged` (quoted in LAX), `book`
   *  (the mid of a resting book, for a market with no trade in the ticker
   *  window — see `IgniteBookMid`). */
  readonly via: 'anchor' | 'direct' | 'bridged' | 'book';
  /** Set only on a `book` price: true when just one side was quoted, so the
   *  mid is really a single resting order rather than a midpoint. */
  readonly oneSided?: boolean;
  /** The market's rolling 24h volume in USD, when it can be worked out.
   *  Low volume does not make the price wrong, but it makes it thin. */
  readonly volumeUsd: number | null;
}

export type IgnitePrices = Readonly<Record<string, IgnitePrice>>;

/**
 * A price read off a market's resting book rather than off a trade.
 *
 * Ignite's `/tickers` lists only markets that traded in the last 24 hours,
 * so a quiet market vanishes from it entirely — and when the quiet one is a
 * dollar-quoted LAX market, LAX loses its price and takes every
 * LAX-quoted token down with it (JOT, MUSA, FGPT, HEX, ONE, TUA, COLLE,
 * IMAGE). Those books are not empty, though: market makers are still
 * quoting. The mid of a two-sided book is a real, current price, so it
 * stands in where a trade is missing — and never where one exists, since
 * `better()` ranks every traded price above every book price.
 */
export interface IgniteBookMid {
  /** `BASE_QUOTE`, as Ignite spells it. */
  readonly tickerId: string;
  readonly base: string;
  readonly target: string;
  /** Mid of best bid and best ask, or the one side that is quoted. */
  readonly mid: number;
  /** True when only one side had an order. */
  readonly oneSided: boolean;
}

/**
 * Best bid, best ask and their mid for one book, or null when neither side
 * has an order (an empty book is not a price of zero).
 *
 * Levels are already best-first and validated by `parseOrderbook`.
 */
export function igniteBookMid(book: IgniteOrderbook, base: string, target: string): IgniteBookMid | null {
  const bid = positive(book.bids[0]?.[0]);
  const ask = positive(book.asks[0]?.[0]);
  if (bid === null && ask === null) return null;
  // A crossed book (bid above ask) is a venue bug, not a price.
  if (bid !== null && ask !== null && bid > ask) return null;
  const mid = bid !== null && ask !== null ? (bid + ask) / 2 : (bid ?? ask)!;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  return { tickerId: book.tickerId, base, target, mid, oneSided: bid === null || ask === null };
}

/** A decimal string from the wire as a positive finite number, or null.
 *  Prices here feed display and fiat conversion, never an order, so a
 *  Number is the right type — amounts that must round-trip exactly keep
 *  using the fixed-18 BigInt path in ignite-market-data.ts. */
function positive(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Does `candidate` beat `held` for the same symbol?
 *
 *  A price someone actually paid always beats a price merely quoted, so a
 *  traded market outranks a book mid whatever the volumes say. Among
 *  traded markets the deeper book wins, then a dollar-quoted one, then the
 *  lexically first ticker id, so the answer never depends on the order the
 *  API happened to serve. Among book mids a two-sided book wins, then the
 *  same dollar-quoted and lexical tie-breaks. */
function better(candidate: IgnitePrice, held: IgnitePrice | undefined): boolean {
  if (!held) return true;
  if (held.via === 'anchor') return false;

  const quoted = (p: IgnitePrice) => p.via === 'book';
  if (quoted(candidate) !== quoted(held)) return !quoted(candidate);

  if (quoted(candidate)) {
    if (candidate.oneSided !== held.oneSided) return !candidate.oneSided;
  } else {
    const a = candidate.volumeUsd ?? -1;
    const b = held.volumeUsd ?? -1;
    if (a !== b) return a > b;
  }

  const dollarQuoted = (p: IgnitePrice) => p.via === 'direct';
  if (dollarQuoted(candidate) !== dollarQuoted(held)) return dollarQuoted(candidate);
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
export function igniteUsdPrices(
  tickers: readonly IgniteTicker[],
  books: readonly IgniteBookMid[] = [],
): IgnitePrices {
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

  /** The same, for a price read off a resting book. No volume: nothing
   *  traded, which is the whole reason this market is not in the tickers. */
  const offerBook = (symbol: string, usd: number, book: IgniteBookMid) => {
    if (symbol in IGNITE_USD_ANCHORS) return;
    if (!Number.isFinite(usd) || usd <= 0) return;
    const candidate: IgnitePrice = {
      symbol, usd, market: book.tickerId, via: 'book',
      volumeUsd: null, oneSided: book.oneSided,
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

  /* Pass 1b — the same, from resting books. This is what keeps LAX priced
     on a day when no dollar-quoted LAX market has traded: USDC_LAX and
     USDT_LAX still have live quotes even when neither appears in the
     tickers. A book price never displaces a traded one (see `better`). */
  for (const book of books) {
    const baseAnchor = usdOf(book.base);
    const targetAnchor = usdOf(book.target);

    if (book.target in IGNITE_USD_ANCHORS && targetAnchor !== null) {
      offerBook(book.base, book.mid * targetAnchor, book);
    }
    if (book.base in IGNITE_USD_ANCHORS && baseAnchor !== null) {
      offerBook(book.target, baseAnchor / book.mid, book);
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

    /* And from LAX-quoted books, for the markets that did not trade. */
    for (const book of books) {
      if (book.target === IGNITE_BRIDGE_ASSET) {
        offerBook(book.base, book.mid * laxUsd, book);
      } else if (book.base === IGNITE_BRIDGE_ASSET) {
        offerBook(book.target, laxUsd / book.mid, book);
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
export async function fetchIgniteUsdPrices(
  options: IgniteRequestOptions & { rescue?: readonly string[] } = {},
): Promise<IgnitePrices> {
  const tickers = await fetchIgniteTickers(options);
  const priced = igniteUsdPrices(tickers);

  /* Which symbols were we counting on, and did the tickers deliver them?
     `/tickers` drops a market the moment it goes 24 hours without a fill,
     and on a quiet day that has taken out LAX (which every other market is
     quoted against) and LITHO (the chain's own coin) at the same time —
     while both books were still quoted on both sides. Rather than render
     "—" for most of the wallet, read the books of the quiet markets that
     would have priced what is missing.

     The caller names the symbols worth that extra request, because only
     the caller knows which assets it shows; the bridge asset is always
     worth it, since every other market is priced through it. */
  const wanted = new Set(
    [IGNITE_BRIDGE_ASSET, ...(options.rescue ?? [])].map((s) => s.trim().toUpperCase()),
  );
  const missing = [...wanted].filter((symbol) => !priced[symbol]);
  if (missing.length === 0) return priced;   // nothing to rescue: no extra calls

  const traded = new Set(tickers.map((t) => t.tickerId.toUpperCase()));
  let quiet: IgnitePair[];
  try {
    quiet = (await fetchIgnitePairs(options))
      // Only a market quoted against a dollar anchor can start a price off.
      // Everything quoted in LAX follows from LAX for free, in pass 2.
      .filter((p) => p.base in IGNITE_USD_ANCHORS || p.target in IGNITE_USD_ANCHORS)
      .filter((p) => !traded.has(p.tickerId.toUpperCase()))
      .filter((p) => missing.includes(p.base) || missing.includes(p.target))
      // Deterministic, so the set of books read never depends on the order
      // the API served them — and the bridge asset first, because its price
      // is the one that unlocks every other market.
      .sort((a, b) => {
        const bridge = (p: IgnitePair) => (p.base === IGNITE_BRIDGE_ASSET || p.target === IGNITE_BRIDGE_ASSET ? 0 : 1);
        return bridge(a) - bridge(b) || (a.tickerId < b.tickerId ? -1 : a.tickerId > b.tickerId ? 1 : 0);
      })
      .slice(0, MAX_QUIET_BOOKS);
  } catch {
    return priced;             // no pair list, nothing to rescue with
  }
  if (quiet.length === 0) return priced;

  const read = await Promise.all(quiet.map(async (pair) => {
    try {
      const book = await fetchIgniteOrderbook(pair.tickerId, { ...options, depth: 2 });
      return igniteBookMid(book, pair.base, pair.target);
    } catch { return null; }     // best-effort: one bad book prices nothing
  }));
  const mids = read.filter((b): b is IgniteBookMid => b !== null);
  return mids.length === 0 ? priced : igniteUsdPrices(tickers, mids);
}

/** How many quiet books one price refresh will open. The wallet's own
 *  Ignite-priced list needs six on the worst day seen (LAX and LITHO
 *  against both stablecoins, either way round); eight leaves room without
 *  letting a venue that lists dozens of quiet markets turn one price
 *  refresh into dozens of requests. */
const MAX_QUIET_BOOKS = 8;
