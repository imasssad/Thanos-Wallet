// Copied from packages/sdk-core/src/swaps/ignite-market-data.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Ignite's public market data, and an executable price read from the book.
 *
 * Ignite has no quote endpoint. That is not an omission we are working
 * around: their team confirmed it (2026-12-08) and the published spec,
 * docs/integrations/IGNITE-market-data-openapi.json, has no /quote,
 * /estimate or dry-run anywhere. `POST /v1/orders` places a live order.
 *
 * So a price comes from the order book: walk the levels the trade would
 * actually eat and total them. That is the only honest number to put in
 * front of someone before they commit, and it is also the number a capped
 * order needs — Ignite's advice for a price limit is a limit order with
 * timeInForce IOC at the worst price you will accept, which is exactly
 * `worstPrice` below.
 *
 * These endpoints need no login, and unlike the trading routes they are not
 * geo-blocked (those answer 451 RESTRICTED_JURISDICTION outside the allowed
 * jurisdictions — including from our own CI).
 *
 * Everything stays exact. Prices and sizes arrive as decimal strings, are
 * scaled to fixed-18 BigInt for the arithmetic, and go back out as decimal
 * strings; no amount ever becomes a Number. Division truncates, and the
 * truncation is always in the user's disfavour, so a quote never promises
 * more than the book would pay.
 */

import { fromScaledBigInt, isDecimalString, toScaledBigInt } from './amount';
import { SwapResponseInvalid, assertNoErrorEnvelope } from './validate';

/** Documented base URL for every Ignite API, public and authenticated. */
export const IGNITE_API_BASE = 'https://api.ignite.trade';

/** Fixed-18 is the ledger's own scale (`amountRaw` is "exact fixed-18"), so
 *  it is the scale the arithmetic here works in. */
const SCALE = 18;
const ONE = 10n ** BigInt(SCALE);

/* ─── Errors ─────────────────────────────────────────────────────────────
   A shape we cannot read is a `SwapResponseInvalid` — the house type, used
   by every other provider path. Everything else that means "no price right
   now" is an `IgniteUnavailable` carrying a code the UI can branch on; a
   restricted jurisdiction in particular is not a fault, it is an answer, and
   the screen should say so rather than show a spinner forever. */

export type IgniteUnavailableCode =
  | 'RATE_LIMITED'
  /** A restart: 503, or a 502 while Ignite's CORS update is not yet live.
   *  Transient and worth re-asking, unlike a refusal. */
  | 'RESTARTING'
  | 'RESTRICTED_JURISDICTION'
  | 'NOT_FOUND'
  | 'SERVER_ERROR'
  | 'NETWORK'
  | 'TIMEOUT'
  /** No more specific code — the caller said only that Ignite can't serve
   *  this right now. */
  | 'UNKNOWN';

export class IgniteUnavailable extends Error {
  readonly code: IgniteUnavailableCode;
  /** From Retry-After on a 429, in seconds, when the server sent one. */
  readonly retryAfterSeconds?: number;
  constructor(message = 'Ignite DEX is unavailable', code: IgniteUnavailableCode = 'UNKNOWN', retryAfterSeconds?: number) {
    super(message);
    this.name = 'IgniteUnavailable';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/* ─── Wire types ─────────────────────────────────────────────────────── */

/** One active spot pair. Field names are Ignite's (snake_case on the public
 *  market-data API; the trading API is camelCase). */
export interface IgnitePair {
  readonly tickerId: string;
  readonly base: string;
  readonly target: string;
  readonly poolId: string;
  readonly tradeUrl: string;
}

export interface IgniteTicker {
  readonly tickerId: string;
  readonly base: string;
  readonly target: string;
  readonly lastPrice: string;
  readonly baseVolume: string;
  readonly targetVolume: string;
  /** Null when that side of the book is empty — not zero. A zero bid would
   *  read as "someone is bidding nothing", which is a different claim. */
  readonly bid: string | null;
  readonly ask: string | null;
  readonly high: string;
  readonly low: string;
}

/** `[price, size]`, both decimal strings, as the spec's PriceLevel. */
export type IgniteLevel = readonly [price: string, size: string];

export interface IgniteOrderbook {
  readonly tickerId: string;
  /** Milliseconds, as the 13-digit string the spec specifies. */
  readonly timestamp: string;
  /** Best first: bids descending, asks ascending. Checked, not assumed. */
  readonly bids: readonly IgniteLevel[];
  readonly asks: readonly IgniteLevel[];
}

/* ─── Reading a response ─────────────────────────────────────────────── */

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SwapResponseInvalid(`${what} was not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function text(o: Record<string, unknown>, key: string, what: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new SwapResponseInvalid(`${what}: ${key} is missing or not a string`);
  }
  return v;
}

function decimal(o: Record<string, unknown>, key: string, what: string): string {
  const v = o[key];
  if (!isDecimalString(v)) {
    throw new SwapResponseInvalid(`${what}: ${key} is not a decimal string`);
  }
  return v.trim();
}

function decimalOrNull(o: Record<string, unknown>, key: string, what: string): string | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  if (!isDecimalString(v)) {
    throw new SwapResponseInvalid(`${what}: ${key} is neither null nor a decimal string`);
  }
  return v.trim();
}

function parsePair(value: unknown): IgnitePair {
  const o = asRecord(value, 'Pair');
  return {
    tickerId: text(o, 'ticker_id', 'Pair'),
    base: text(o, 'base_currency', 'Pair'),
    target: text(o, 'target_currency', 'Pair'),
    poolId: text(o, 'pool_id', 'Pair'),
    tradeUrl: text(o, 'trade_url', 'Pair'),
  };
}

function parseTicker(value: unknown): IgniteTicker {
  const o = asRecord(value, 'Ticker');
  return {
    tickerId: text(o, 'ticker_id', 'Ticker'),
    base: text(o, 'base_currency', 'Ticker'),
    target: text(o, 'target_currency', 'Ticker'),
    lastPrice: decimal(o, 'last_price', 'Ticker'),
    baseVolume: decimal(o, 'base_volume', 'Ticker'),
    targetVolume: decimal(o, 'target_volume', 'Ticker'),
    bid: decimalOrNull(o, 'bid', 'Ticker'),
    ask: decimalOrNull(o, 'ask', 'Ticker'),
    high: decimal(o, 'high', 'Ticker'),
    low: decimal(o, 'low', 'Ticker'),
  };
}

/** Levels, checked for the one property the walk below depends on: that they
 *  are sorted best-first. An unsorted book would be walked in the wrong
 *  order and produce a price nobody could get, so it is refused outright. */
function parseLevels(value: unknown, side: 'bids' | 'asks'): IgniteLevel[] {
  if (!Array.isArray(value)) throw new SwapResponseInvalid(`Orderbook: ${side} is not an array`);
  const out: IgniteLevel[] = [];
  let previous: bigint | null = null;
  for (const raw of value) {
    if (!Array.isArray(raw) || raw.length !== 2) {
      throw new SwapResponseInvalid(`Orderbook: a ${side} level is not [price, size]`);
    }
    const [p, s] = raw as unknown[];
    if (!isDecimalString(p) || !isDecimalString(s)) {
      throw new SwapResponseInvalid(`Orderbook: a ${side} level is not a pair of decimal strings`);
    }
    const price = toScaledBigInt(p, SCALE);
    const size = toScaledBigInt(s, SCALE);
    if (price <= 0n || size <= 0n) {
      throw new SwapResponseInvalid(`Orderbook: a ${side} level is not above zero`);
    }
    if (previous !== null) {
      const sorted = side === 'asks' ? price >= previous : price <= previous;
      if (!sorted) throw new SwapResponseInvalid(`Orderbook: ${side} are not sorted best first`);
    }
    previous = price;
    out.push([p.trim(), s.trim()] as const);
  }
  return out;
}

function parseOrderbook(value: unknown): IgniteOrderbook {
  const o = asRecord(value, 'Orderbook');
  const book: IgniteOrderbook = {
    tickerId: text(o, 'ticker_id', 'Orderbook'),
    timestamp: text(o, 'timestamp', 'Orderbook'),
    bids: parseLevels(o.bids, 'bids'),
    asks: parseLevels(o.asks, 'asks'),
  };
  // A crossed book (best bid at or above best ask) is not a market, it is a
  // broken feed. Quoting from it would invent a price.
  if (book.bids.length && book.asks.length) {
    const bestBid = toScaledBigInt(book.bids[0][0], SCALE);
    const bestAsk = toScaledBigInt(book.asks[0][0], SCALE);
    if (bestBid >= bestAsk) {
      throw new SwapResponseInvalid('Orderbook: best bid is at or above best ask (crossed)');
    }
  }
  return book;
}

/* ─── Fetching ───────────────────────────────────────────────────────── */

/** The slice of `fetch` this module uses, so a test can pass a function
 *  rather than a server, and so this file stays free of DOM types. */
export type IgniteFetch = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface IgniteRequestOptions {
  readonly apiBase?: string;
  readonly fetchImpl?: IgniteFetch;
  /** Default 10s: a Swap screen must not hang on a slow venue. */
  readonly timeoutMs?: number;
}

function resolveFetch(options: IgniteRequestOptions): IgniteFetch {
  const impl = options.fetchImpl ?? (globalThis as { fetch?: IgniteFetch }).fetch;
  if (!impl) throw new IgniteUnavailable('No fetch implementation available', 'NETWORK');
  return impl;
}

async function getJson(path: string, options: IgniteRequestOptions): Promise<unknown> {
  const base = (options.apiBase ?? IGNITE_API_BASE).replace(/\/+$/, '');
  const impl = resolveFetch(options);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  let response: Awaited<ReturnType<IgniteFetch>>;
  try {
    response = await impl(`${base}${path}`, {
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
  } catch (e) {
    const aborted = controller?.signal.aborted === true;
    throw new IgniteUnavailable(
      aborted ? 'Ignite did not answer in time' : 'Could not reach Ignite',
      aborted ? 'TIMEOUT' : 'NETWORK',
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!response.ok) {
    const retryAfter = Number(response.headers?.get('retry-after') ?? '');
    switch (response.status) {
      case 429:
        throw new IgniteUnavailable('Ignite is rate limiting us', 'RATE_LIMITED',
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
      case 451:
        throw new IgniteUnavailable('Ignite is not available in this location', 'RESTRICTED_JURISDICTION');
      case 502:
      case 503:
      case 504:
        // A restart, which Ignite answers with Retry-After: 5.
        throw new IgniteUnavailable('Ignite is restarting', 'RESTARTING',
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5);
      case 404:
        throw new IgniteUnavailable('Ignite does not list this market', 'NOT_FOUND');
      default:
        throw new IgniteUnavailable(`Ignite answered ${response.status}`, 'SERVER_ERROR');
    }
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SwapResponseInvalid('Ignite sent a body that is not JSON');
  }
  // A 200 carrying an error envelope is the dangerous case: read as success
  // it would put an error object where a price belongs.
  if (!Array.isArray(body)) assertNoErrorEnvelope(body);
  return body;
}

/** Every active public spot pair. */
export async function fetchIgnitePairs(options: IgniteRequestOptions = {}): Promise<IgnitePair[]> {
  const body = await getJson('/v1/market-data/pairs', options);
  if (!Array.isArray(body)) throw new SwapResponseInvalid('Pairs response was not an array');
  return body.map(parsePair);
}

/** Rolling 24-hour statistics, including the best bid and ask per market. */
export async function fetchIgniteTickers(options: IgniteRequestOptions = {}): Promise<IgniteTicker[]> {
  const body = await getJson('/v1/market-data/tickers', options);
  if (!Array.isArray(body)) throw new SwapResponseInvalid('Tickers response was not an array');
  return body.map(parseTicker);
}

/**
 * Two-sided depth for one market.
 *
 * `depth` is total levels across both sides, split evenly (the spec's own
 * wording); 0 or 500 gives the maximum of 250 per side. The default here is
 * the spec's 100 — deep enough to price an ordinary swap, small enough not
 * to pull a megabyte into a wallet.
 */
export async function fetchIgniteOrderbook(
  tickerId: string,
  options: IgniteRequestOptions & { depth?: number } = {},
): Promise<IgniteOrderbook> {
  if (!/^[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(tickerId)) {
    throw new SwapResponseInvalid(`Not a ticker id: ${JSON.stringify(tickerId)}`);
  }
  const depth = options.depth ?? 100;
  if (!Number.isInteger(depth) || depth < 0 || depth > 500) {
    throw new SwapResponseInvalid(`Implausible depth ${depth}`);
  }
  const path = `/v1/market-data/orderbook?ticker_id=${encodeURIComponent(tickerId)}&depth=${depth}`;
  const book = parseOrderbook(await getJson(path, options));
  if (book.tickerId.toUpperCase() !== tickerId.toUpperCase()) {
    // Answering about another market is worse than not answering.
    throw new SwapResponseInvalid(`Asked for ${tickerId}, Ignite answered for ${book.tickerId}`);
  }
  return book;
}

/* ─── Pricing from the book ──────────────────────────────────────────── */

/** `BASE_QUOTE`, Ignite's ticker id form. */
export function igniteTickerId(base: string, quote: string): string {
  return `${base.trim().toUpperCase()}_${quote.trim().toUpperCase()}`;
}

export type IgniteSide = 'buy' | 'sell';

export interface BookQuote {
  readonly tickerId: string;
  readonly side: IgniteSide;
  /** What the user puts in: quote asset on a buy, base asset on a sell. */
  readonly spend: string;
  /** What the book pays out for it, rounded down. */
  readonly receive: string;
  /** Average executed price, quote per base — the market's own convention,
   *  the same way round whichever side was traded. */
  readonly price: string;
  /** What one unit of what the user spends buys of what they receive. This
   *  is the only rate that reads correctly in the trade's own direction:
   *  `price` is quote-per-base, so on a buy it is the inverse of what the
   *  screen wants to say. */
  readonly unitRate: string;
  /** The last level touched — the cap a limit IOC order has to allow. */
  readonly worstPrice: string;
  /** How many levels the trade would eat. */
  readonly levels: number;
  /** False when the book ran out first: `spend` and `receive` then describe
   *  only the part that would fill, and the caller must say so rather than
   *  present it as the whole trade. */
  readonly complete: boolean;
}

/**
 * Price an amount against a book snapshot.
 *
 * A buy spends the quote asset for base and eats the asks; a sell spends the
 * base asset for quote and eats the bids. Nothing here touches the network,
 * so it is exactly testable — and it has to be: this is the number the user
 * decides on.
 */
export function quoteFromBook(book: IgniteOrderbook, side: IgniteSide, amount: string): BookQuote {
  const spend = toScaledBigInt(amount, SCALE);
  if (spend <= 0n) throw new SwapResponseInvalid('Amount to swap must be above zero');

  const levels = side === 'buy' ? book.asks : book.bids;
  let remaining = spend;
  let received = 0n;
  let used = 0;
  let worst = 0n;

  for (const [p, s] of levels) {
    if (remaining <= 0n) break;
    const price = toScaledBigInt(p, SCALE);
    const size = toScaledBigInt(s, SCALE);

    if (side === 'buy') {
      // This level costs price × size of the quote asset for `size` base.
      const cost = (price * size) / ONE;
      if (cost <= 0n) continue;
      const take = remaining < cost ? remaining : cost;
      // Truncating division: the user receives whole units the book covers,
      // never a rounded-up amount it would not actually pay.
      received += (take * ONE) / price;
      remaining -= take;
    } else {
      const take = remaining < size ? remaining : size;
      received += (take * price) / ONE;
      remaining -= take;
    }
    worst = price;
    used += 1;
  }

  const filled = spend - remaining;
  if (filled <= 0n || received <= 0n) {
    throw new IgniteUnavailable('No liquidity on this side of the book', 'NOT_FOUND');
  }

  // Average price in quote per base, whichever way round the trade ran.
  const base = side === 'buy' ? received : filled;
  const quote = side === 'buy' ? filled : received;
  return {
    tickerId: book.tickerId,
    side,
    spend: fromScaledBigInt(filled, SCALE),
    receive: fromScaledBigInt(received, SCALE),
    price: fromScaledBigInt((quote * ONE) / base, SCALE),
    unitRate: fromScaledBigInt((received * ONE) / filled, SCALE),
    worstPrice: fromScaledBigInt(worst, SCALE),
    levels: used,
    complete: remaining === 0n,
  };
}

/** Fetch the book and price an amount against it, in one call. */
export async function quoteIgniteSwap(
  tickerId: string,
  side: IgniteSide,
  amount: string,
  options: IgniteRequestOptions & { depth?: number } = {},
): Promise<BookQuote> {
  return quoteFromBook(await fetchIgniteOrderbook(tickerId, options), side, amount);
}
