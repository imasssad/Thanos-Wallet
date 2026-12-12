// Copied from packages/sdk-core/src/swaps/ignite-trading.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Ignite's authenticated trading API: sign in, read the account, place and
 * cancel orders.
 *
 * Three things about this venue shape everything below.
 *
 * It is CUSTODIAL. Nothing here signs a transaction or moves a token. An
 * order spends a balance Ignite already holds, so every call is a request
 * about their ledger, not ours.
 *
 * It decides what a caller may do from the CALLER'S IP (451
 * RESTRICTED_JURISDICTION). So these calls must leave the user's own
 * machine. Routing them through a server of ours would put our jurisdiction
 * in place of the user's, which is not a proxy — it is answering a
 * compliance question with someone else's answer. The public market-data
 * routes may be proxied (ignite-market-data.ts); these may not.
 *
 * It takes prices and sizes as JSON NUMBERS. A wallet holds exact decimal
 * strings, and a double cannot carry every one of them, so `toWireNumber`
 * refuses any value that does not survive the round trip instead of sending
 * a number the user never agreed to. Ignite confirmed on 2026-12-10 that
 * decimal strings are not accepted today, so this stays.
 *
 * A BROWSER may call it from two origins only. Since 2026-12-10 Ignite
 * answers CORS for https://thanos.fi and https://devapp.thanos.fi
 * (`IGNITE_BROWSER_ORIGINS`): the preflight allows `authorization` and
 * `content-type`, which is everything `request` below sends, and every
 * reply carries the headers — 401, 429, 451 and 503 included — with
 * Retry-After and the RateLimit-* headers exposed. Ignite named two
 * replies that do not: the 429 its proxy sends on bursts of GET /v1/orders,
 * and the brief 503 while the API restarts. To a page those two look like
 * a dead network, not a refusal, which is why the web client treats an
 * unreadable reply on an allowed origin as "try again shortly" rather than
 * as being shut out. The desktop app, the extension and React Native are
 * not subject to CORS and read every reply.
 */
import { InvalidAmount, fromScaledBigInt, isDecimalString, toScaledBigInt } from './amount';
import { IgniteUnavailable, IGNITE_API_BASE, type IgniteFetch, type IgniteSide } from './ignite-market-data';
import { SwapResponseInvalid } from './validate';

const SCALE = 18;

/* ───────────────────────────── errors ───────────────────────────── */

/**
 * A refusal Ignite gave us, with the code it named.
 *
 * Worth keeping distinct from IgniteUnavailable: that one means we could not
 * get an answer, this one means we got one and it was no. The difference
 * decides whether retrying can possibly help.
 */
export class IgniteTradingError extends Error {
  readonly code: string;
  readonly status: number;
  /** The server's own sentence, when it sent one worth showing. */
  readonly detail?: string;
  constructor(message: string, code: string, status: number, detail?: string) {
    super(message);
    this.name = 'IgniteTradingError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/* ───────────────────────── browser origins ───────────────────────── */

/**
 * The web origins Ignite answers CORS for (confirmed by Ignite, and checked
 * against the live API, on 2026-12-10). A page anywhere else — localhost, a
 * preview deployment, a copy of the wallet on another domain — cannot read
 * the trading API at all, and never will until Ignite adds its origin.
 */
export const IGNITE_BROWSER_ORIGINS: readonly string[] = [
  'https://thanos.fi',
  'https://devapp.thanos.fi',
];

/**
 * Whether a page at `origin` can read Ignite's trading API.
 *
 * Exact match on scheme and host, as CORS itself compares them: a
 * subdomain, a port or plain http is a different origin. Only meaningful in
 * a browser — the other clients are not subject to CORS and should not ask.
 */
export function igniteAllowsBrowserOrigin(origin: string | null | undefined): boolean {
  if (typeof origin !== 'string') return false;
  return IGNITE_BROWSER_ORIGINS.includes(origin.trim().replace(/\/+$/, '').toLowerCase());
}

/* ───────────────────────────── session ───────────────────────────── */

export interface IgniteSession {
  readonly token: string;
  /** Unix ms. Ignite says eight hours; a JWT `exp` wins when it has one. */
  readonly expiresAt: number;
  readonly address: string;
}

/** Whether a session is still worth sending, with a minute of slack. */
export function isSessionLive(session: IgniteSession | null, now = Date.now()): boolean {
  return !!session && session.expiresAt - 60_000 > now;
}

/**
 * The `exp` a JWT carries, read without verifying it.
 *
 * We are not the audience for this token and have no key to check it with:
 * the claim is used only to stop sending a token Ignite will reject anyway.
 * Anything unreadable falls back to the documented eight hours.
 */
function expiryFromJwt(token: string, fallbackMs: number): number {
  const part = token.split('.')[1];
  if (!part) return fallbackMs;
  try {
    const json = typeof atob === 'function'
      ? atob(part.replace(/-/g, '+').replace(/_/g, '/'))
      : Buffer.from(part, 'base64').toString('utf8');
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) return exp * 1000;
  } catch { /* not a JWT we can read; the fallback is correct */ }
  return fallbackMs;
}

/* ───────────────────────────── wire types ───────────────────────────── */

export type IgniteOrderStatus =
  | 'pending' | 'open' | 'resting' | 'partially_filled' | 'filled'
  | 'pending_cancel' | 'cancelled' | 'partially_filled_cancelled'
  | 'rejected' | 'expired' | 'triggered' | 'failed';

export type IgniteOrderType = 'limit' | 'market';
export type IgniteTimeInForce = 'GTC' | 'IOC' | 'FOK';

export interface IgniteMarket {
  readonly symbol: string;
  readonly type: 'spot' | 'perp';
  readonly status: 'active' | 'paused' | 'delisted';
  readonly tradingEnabled: boolean;
  readonly takerFeeBps: number;
  readonly makerFeeBps: number;
  /** Null where Ignite does not enforce the constraint. Exact strings. */
  readonly tickSize: string | null;
  readonly sizeStep: string | null;
  readonly minOrderSize: string | null;
  readonly maxOrderSize: string | null;
  readonly chainId: number | null;
  /** The only LAX contract this market will spend. */
  readonly laxTokenAddress: string | null;
  /** Ignite's own 24h change, as a signed percent. Null where it has no
   *  24h reference price (their note, 2026-12-11) — never 0 for "unknown".
   *  This route is region-checked, so a blocked caller sees no change at
   *  all; the public tickers route carries no change figure. */
  readonly change24h: number | null;
  /** A price for a market with no recent trade: the tickers route lists
   *  only markets traded in the last 24 hours, and this covers the quiet
   *  ones. Exact decimal string. */
  readonly markPrice: string | null;
}

export interface IgniteBalance {
  readonly asset: string;
  /** Exact human amounts. Ignite sends numbers too; these are the strings. */
  readonly total: string;
  readonly available: string;
  readonly reserved: string;
  readonly chainId: number | null;
  readonly tokenAddress: string | null;
  readonly provenance: 'chain' | 'unresolved' | 'pooled';
}

export interface IgnitePortfolio {
  readonly address: string;
  readonly equity: string;
  readonly freeCollateral: string;
  readonly balances: readonly IgniteBalance[];
}

export interface IgniteFill {
  readonly orderId: string;
  readonly market: string;
  readonly price: string;
  readonly size: string;
  readonly feeAsset: string | null;
  readonly feeAmount: string;
  readonly createdAt: string | null;
}

export interface IgniteOrder {
  readonly id: string;
  readonly market: string;
  readonly side: IgniteSide;
  readonly type: IgniteOrderType;
  readonly status: IgniteOrderStatus;
  readonly price: string | null;
  readonly size: string;
  readonly filledSize: string;
  readonly remainingSize: string | null;
  readonly clientOrderId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IgniteOrderResult {
  readonly accepted: boolean;
  readonly orderId: string;
  readonly status: IgniteOrderStatus;
  readonly filledSize: string;
  readonly fills: readonly IgniteFill[];
  readonly clientOrderId: string | null;
  /** Set only when the matching engine refused it — on an HTTP 200. */
  readonly rejectCode: string | null;
  readonly rejectReason: string | null;
}

/* ───────────────────────────── parsing ───────────────────────────── */

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SwapResponseInvalid(`${what} was not an object`);
  }
  return value as Record<string, unknown>;
}

function text(o: Record<string, unknown>, key: string, what: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new SwapResponseInvalid(`${what}.${key} was not a string`);
  return v;
}

function textOrNull(o: Record<string, unknown>, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

function bool(o: Record<string, unknown>, key: string, what: string): boolean {
  const v = o[key];
  if (typeof v !== 'boolean') throw new SwapResponseInvalid(`${what}.${key} was not a boolean`);
  return v;
}

function intOrNull(o: Record<string, unknown>, key: string): number | null {
  const v = o[key];
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

function oneOf<T extends string>(o: Record<string, unknown>, key: string, allowed: readonly T[], what: string): T {
  const v = o[key];
  if (typeof v !== 'string' || !allowed.includes(v as T)) {
    throw new SwapResponseInvalid(`${what}.${key} was not one of ${allowed.join(', ')}`);
  }
  return v as T;
}

/**
 * A quantity from the wire, as an exact decimal string.
 *
 * Ignite sends numbers, and sometimes an exact string beside them
 * (`amountExact`, `availableRaw`). The string is always preferred: it is
 * what the ledger holds, and the number beside it has already been through a
 * double. A number on its own is accepted but must be finite — never NaN or
 * Infinity dressed up as a quantity.
 */
function quantity(o: Record<string, unknown>, key: string, what: string, exactKey?: string, rawKey?: string): string {
  if (exactKey && isDecimalString(o[exactKey])) return o[exactKey] as string;
  if (rawKey && typeof o[rawKey] === 'string' && /^-?[0-9]+$/.test(o[rawKey] as string)) {
    return fromScaledBigInt(BigInt(o[rawKey] as string), SCALE);
  }
  const v = o[key];
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new SwapResponseInvalid(`${what}.${key} was not a finite number`);
    return normalizeNumber(v);
  }
  if (isDecimalString(v)) return v;
  throw new SwapResponseInvalid(`${what}.${key} was not a quantity`);
}

function quantityOrNull(o: Record<string, unknown>, key: string, what: string): string | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  return quantity(o, key, what);
}

/** A JS number as a plain decimal string — never exponent notation. */
function normalizeNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return String(value);
  const s = String(value);
  if (!/e/i.test(s)) return s;
  // 1e-7 and friends: expand rather than hand an exponent to a decimal parser.
  return value.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
}

function parseMarket(value: unknown): IgniteMarket {
  const o = asRecord(value, 'Market');
  return {
    symbol: text(o, 'symbol', 'Market'),
    type: oneOf(o, 'type', ['spot', 'perp'] as const, 'Market'),
    status: oneOf(o, 'status', ['active', 'paused', 'delisted'] as const, 'Market'),
    tradingEnabled: bool(o, 'tradingEnabled', 'Market'),
    takerFeeBps: typeof o.takerFeeBps === 'number' ? o.takerFeeBps : 0,
    makerFeeBps: typeof o.makerFeeBps === 'number' ? o.makerFeeBps : 0,
    tickSize: quantityOrNull(o, 'tickSize', 'Market'),
    sizeStep: quantityOrNull(o, 'sizeStep', 'Market'),
    minOrderSize: quantityOrNull(o, 'minOrderSize', 'Market'),
    maxOrderSize: quantityOrNull(o, 'maxOrderSize', 'Market'),
    chainId: intOrNull(o, 'chainId'),
    laxTokenAddress: textOrNull(o, 'laxTokenAddress'),
    change24h: typeof o.change24h === 'number' && Number.isFinite(o.change24h) ? o.change24h : null,
    markPrice: quantityOrNull(o, 'markPrice', 'Market'),
  };
}

function parseBalance(value: unknown): IgniteBalance {
  const o = asRecord(value, 'Balance');
  const provenance = typeof o.provenance === 'string' && ['chain', 'unresolved', 'pooled'].includes(o.provenance)
    ? (o.provenance as IgniteBalance['provenance'])
    : 'unresolved';
  return {
    asset: text(o, 'asset', 'Balance'),
    total: quantity(o, 'total', 'Balance', 'amountExact', 'amountRaw'),
    available: quantity(o, 'available', 'Balance', 'availableExact', 'availableRaw'),
    reserved: quantity(o, 'reserved', 'Balance'),
    chainId: intOrNull(o, 'chainId'),
    tokenAddress: textOrNull(o, 'tokenAddress'),
    provenance,
  };
}

function parsePortfolio(value: unknown): IgnitePortfolio {
  const o = asRecord(value, 'Portfolio');
  if (!Array.isArray(o.balances)) throw new SwapResponseInvalid('Portfolio.balances was not an array');
  return {
    address: text(o, 'address', 'Portfolio'),
    equity: quantity(o, 'equity', 'Portfolio'),
    freeCollateral: quantity(o, 'freeCollateral', 'Portfolio'),
    balances: o.balances.map(parseBalance),
  };
}

const ORDER_STATUSES: readonly IgniteOrderStatus[] = [
  'pending', 'open', 'resting', 'partially_filled', 'filled', 'pending_cancel',
  'cancelled', 'partially_filled_cancelled', 'rejected', 'expired', 'triggered', 'failed',
];

function parseOrder(value: unknown): IgniteOrder {
  const o = asRecord(value, 'Order');
  return {
    id: text(o, 'id', 'Order'),
    market: text(o, 'market', 'Order'),
    side: oneOf(o, 'side', ['buy', 'sell'] as const, 'Order'),
    type: oneOf(o, 'type', ['limit', 'market'] as const, 'Order'),
    status: oneOf(o, 'status', ORDER_STATUSES, 'Order'),
    price: quantityOrNull(o, 'price', 'Order'),
    size: quantity(o, 'size', 'Order'),
    filledSize: quantity(o, 'filledSize', 'Order'),
    remainingSize: quantityOrNull(o, 'remainingSize', 'Order'),
    clientOrderId: textOrNull(o, 'clientOrderId'),
    createdAt: text(o, 'createdAt', 'Order'),
    updatedAt: text(o, 'updatedAt', 'Order'),
  };
}

function parseFill(value: unknown): IgniteFill {
  const o = asRecord(value, 'Fill');
  return {
    orderId: text(o, 'orderId', 'Fill'),
    market: text(o, 'market', 'Fill'),
    price: quantity(o, 'price', 'Fill'),
    size: quantity(o, 'size', 'Fill'),
    feeAsset: textOrNull(o, 'feeAsset'),
    feeAmount: typeof o.feeAmount === 'number' ? quantity(o, 'feeAmount', 'Fill') : '0',
    createdAt: textOrNull(o, 'createdAt'),
  };
}

function parseOrderResult(value: unknown): IgniteOrderResult {
  const o = asRecord(value, 'OrderResult');
  if (!Array.isArray(o.fills)) throw new SwapResponseInvalid('OrderResult.fills was not an array');
  return {
    accepted: bool(o, 'accepted', 'OrderResult'),
    orderId: text(o, 'orderId', 'OrderResult'),
    status: oneOf(o, 'status', ORDER_STATUSES, 'OrderResult'),
    filledSize: quantity(o, 'filledSize', 'OrderResult'),
    fills: o.fills.map(parseFill),
    clientOrderId: textOrNull(o, 'clientOrderId'),
    rejectCode: textOrNull(o, 'rejectCode'),
    rejectReason: textOrNull(o, 'rejectReason'),
  };
}

/* ───────────────────────── numbers on the wire ───────────────────────── */

/**
 * An exact decimal string as the JSON number Ignite's API takes.
 *
 * Refuses anything a double cannot carry back unchanged. The alternative is
 * sending a size the user never typed — a 0.1 that arrives as
 * 0.10000000000000001 is a different order, and on a venue that holds the
 * funds there is nobody to appeal to afterwards.
 */
export function toWireNumber(value: string, what = 'amount'): number {
  if (!isDecimalString(value)) throw new InvalidAmount(value, `${what} is not a decimal amount`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new InvalidAmount(value, `${what} is out of range`);
  // Compare in fixed-18: 0.10 and 0.1 are the same amount, "0.1" and
  // Number("0.1") must be the same NUMBER once scaled.
  if (toScaledBigInt(normalizeNumber(n), SCALE) !== toScaledBigInt(value, SCALE)) {
    throw new InvalidAmount(
      value,
      `${what} cannot be sent exactly as a number — Ignite's API takes JSON numbers, and this value would change in transit`,
    );
  }
  return n;
}

/** Is `value` a whole multiple of `step`? Exact, in fixed-18. */
export function isMultipleOf(value: string, step: string): boolean {
  const s = toScaledBigInt(step, SCALE);
  if (s === 0n) return true;
  return toScaledBigInt(value, SCALE) % s === 0n;
}

/* ─────────────────────── local order validation ─────────────────────── */

export interface OrderDraft {
  readonly market: string;
  readonly side: IgniteSide;
  readonly type: IgniteOrderType;
  /** Base units, exact decimal string. Omitted for a quote-funded market buy. */
  readonly size?: string;
  /** Quote units, for a market buy funded by spend rather than size. */
  readonly quoteAmount?: string;
  /** Required for a limit order. */
  readonly price?: string;
  readonly timeInForce?: IgniteTimeInForce;
  readonly postOnly?: boolean;
  /**
   * Idempotency key, remembered by Ignite forever. A retry MUST reuse the
   * same value or it places a second order; a new order MUST use a new one.
   */
  readonly clientOrderId: string;
}

/**
 * Everything about an order we can check before spending the user's one
 * chance to place it.
 *
 * Returns the problems in the market's own words. Ignite checks all of this
 * too, but a 400 from a custodial venue after the user pressed the button is
 * a worse place to learn that the size had too many decimals.
 */
export function validateOrderDraft(draft: OrderDraft, market: IgniteMarket | null): string[] {
  const problems: string[] = [];
  if (!draft.clientOrderId) problems.push('This order has no idempotency key.');

  if (draft.type === 'limit' && !draft.price) problems.push('A limit order needs a price.');
  if (draft.type === 'limit' && draft.quoteAmount) problems.push('A limit order is sized in base units, not quote.');
  if (draft.quoteAmount && draft.side !== 'buy') problems.push('Only a buy can be funded by quote amount.');
  if (!draft.size && !draft.quoteAmount) problems.push('This order has no size.');
  if (draft.size && draft.quoteAmount) problems.push('An order takes either a size or a quote amount, not both.');

  for (const [label, value] of [['size', draft.size], ['price', draft.price], ['quote amount', draft.quoteAmount]] as const) {
    if (value === undefined) continue;
    if (!isDecimalString(value)) { problems.push(`The ${label} is not a number.`); continue; }
    if (toScaledBigInt(value, SCALE) <= 0n) problems.push(`The ${label} must be above zero.`);
    try { toWireNumber(value, `The ${label}`); } catch (e) { problems.push((e as Error).message); }
  }

  if (!market) return problems;
  if (market.status !== 'active' || !market.tradingEnabled) {
    problems.push(`${market.symbol} is not trading right now.`);
  }
  if (draft.price && market.tickSize && isDecimalString(draft.price) && !isMultipleOf(draft.price, market.tickSize)) {
    problems.push(`The price must be a multiple of ${market.tickSize}.`);
  }
  if (draft.size && isDecimalString(draft.size)) {
    if (market.sizeStep && !isMultipleOf(draft.size, market.sizeStep)) {
      problems.push(`The size must be a multiple of ${market.sizeStep}.`);
    }
    if (market.minOrderSize && toScaledBigInt(draft.size, SCALE) < toScaledBigInt(market.minOrderSize, SCALE)) {
      problems.push(`The smallest order on ${market.symbol} is ${market.minOrderSize}.`);
    }
    if (market.maxOrderSize && toScaledBigInt(draft.size, SCALE) > toScaledBigInt(market.maxOrderSize, SCALE)) {
      problems.push(`The largest order on ${market.symbol} is ${market.maxOrderSize}.`);
    }
  }
  return problems;
}

/* ───────────────────────── LAX provenance ───────────────────────── */

/**
 * The LAX a market will actually spend.
 *
 * Ignite keeps LAX rows apart by chain and contract, and only a row proven
 * on-chain against this market's own contract can be traded
 * (LAX_PROVENANCE_REQUIRED). Pooling them, or showing a user a total that
 * includes LAX the venue will refuse, would promise a trade that cannot
 * happen.
 */
export function spendableLaxBalance(
  portfolio: IgnitePortfolio | null,
  market: IgniteMarket | null,
): IgniteBalance | null {
  if (!portfolio || !market?.laxTokenAddress || market.chainId === null) return null;
  const want = market.laxTokenAddress.toLowerCase();
  return portfolio.balances.find(b =>
    b.asset.toUpperCase() === 'LAX'
    && b.provenance === 'chain'
    && b.chainId === market.chainId
    && (b.tokenAddress ?? '').toLowerCase() === want,
  ) ?? null;
}

/** Every LAX row the venue is holding but will not let this market spend. */
export function unspendableLaxBalances(
  portfolio: IgnitePortfolio | null,
  market: IgniteMarket | null,
): readonly IgniteBalance[] {
  if (!portfolio) return [];
  const spendable = spendableLaxBalance(portfolio, market);
  return portfolio.balances.filter(b =>
    b.asset.toUpperCase() === 'LAX'
    && b !== spendable
    && toScaledBigInt(b.total, SCALE) > 0n,
  );
}

/* ───────────────────────────── transport ───────────────────────────── */

export interface IgniteTradingOptions {
  /**
   * Where to send these calls. Defaults to Ignite directly, which is the
   * only correct value in a client that runs on the user's own machine — see
   * the note at the top of this file before pointing it anywhere else.
   */
  readonly apiBase?: string;
  readonly fetchImpl?: IgniteFetch;
  readonly timeoutMs?: number;
  readonly session?: IgniteSession | null;
}

type Method = 'GET' | 'POST' | 'DELETE';

interface RequestInitLike {
  method?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  body?: string;
}

async function request(
  path: string,
  method: Method,
  options: IgniteTradingOptions,
  body?: unknown,
  accept: 'json' | 'text' = 'json',
): Promise<unknown> {
  const base = (options.apiBase ?? IGNITE_API_BASE).replace(/\/+$/, '');
  const impl = options.fetchImpl ?? (globalThis as { fetch?: IgniteFetch }).fetch;
  if (!impl) throw new IgniteUnavailable('No fetch implementation available', 'NETWORK');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

  const headers: Record<string, string> = { accept: accept === 'json' ? 'application/json' : 'text/plain' };
  if (options.session) headers.authorization = `Bearer ${options.session.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Awaited<ReturnType<IgniteFetch>>;
  try {
    const init: RequestInitLike = { method, signal: controller?.signal, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    response = await (impl as (url: string, init?: RequestInitLike) => ReturnType<IgniteFetch>)(`${base}${path}`, init);
  } catch (e) {
    const aborted = controller?.signal.aborted === true;
    throw new IgniteUnavailable(
      aborted ? 'Ignite did not answer in time' : 'Could not reach Ignite',
      aborted ? 'TIMEOUT' : 'NETWORK',
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!response.ok) throw await errorFor(response);

  if (accept === 'text') {
    const r = response as unknown as { text?: () => Promise<string> };
    if (typeof r.text !== 'function') throw new SwapResponseInvalid('Ignite sent no readable body');
    const value = (await r.text()).trim();
    if (!value) throw new SwapResponseInvalid('Ignite sent an empty nonce');
    return value;
  }
  try {
    return await response.json();
  } catch {
    throw new SwapResponseInvalid('Ignite sent a body that is not JSON');
  }
}

/** The named refusal behind a non-2xx, or an honest "unavailable". */
async function errorFor(response: Awaited<ReturnType<IgniteFetch>>): Promise<Error> {
  let code = '';
  let detail: string | undefined;
  try {
    const body = await response.json() as { code?: unknown; error?: unknown; message?: unknown };
    if (typeof body?.code === 'string') code = body.code;
    if (typeof body?.error === 'string') detail = body.error;
    else if (typeof body?.message === 'string') detail = body.message;
  } catch { /* a body we cannot read changes nothing about the status */ }

  // These two mean "no answer", not "no" — the rest of the wallet already
  // knows how to say them.
  if (response.status === 451 || code === 'RESTRICTED_JURISDICTION') {
    return new IgniteUnavailable('Ignite is not available in this location', 'RESTRICTED_JURISDICTION');
  }
  if (response.status === 429 || code === 'RATE_LIMITED') {
    return new IgniteUnavailable('Ignite is rate limiting us', 'RATE_LIMITED', retryAfterSeconds(response.headers));
  }
  /* A restart. Ignite answers 503 with Retry-After: 5, and until the update
     that adds its CORS headers lands it can also surface as a 502 (their
     note, 2026-12-11). Both are "ask again in a moment", not "no", so they
     carry the wait rather than becoming a flat refusal. 504 is the same
     shape from any gateway in between.

     Only when the body names no code of its own: a 503 carrying
     OPERATIONAL_PAUSED is a deliberate pause, and reporting that as a
     restart would promise the user it clears in five seconds. */
  if (!code && (response.status === 502 || response.status === 503 || response.status === 504)) {
    return new IgniteUnavailable('Ignite is restarting', 'RESTARTING',
      retryAfterSeconds(response.headers) ?? 5);
  }
  // A status with no code in the body still has a meaning worth keeping:
  // 403 is a refusal and should not fall through to a bare "Ignite
  // answered 403".
  const byStatus: Record<number, string> = {
    401: 'UNAUTHORIZED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    409: 'CONFLICT',
    500: 'INTERNAL_ERROR',
  };
  return new IgniteTradingError(
    detail || `Ignite answered ${response.status}`,
    code || byStatus[response.status] || `HTTP_${response.status}`,
    response.status,
    detail,
  );
}

/**
 * How long Ignite asked us to wait, in seconds.
 *
 * `Retry-After` is in seconds (their note, 2026-12-11): 1 on the proxy's
 * burst 429, 5 on a restart's 503. `RateLimit-Reset` is a UNIX TIME, not a
 * duration — reading it as one would park a screen for fifty thousand
 * years — so it is converted, and only used when Retry-After is absent.
 * Anything implausible is dropped rather than guessed at.
 */
export function retryAfterSeconds(headers?: { get(name: string): string | null }): number | undefined {
  const after = Number(headers?.get('retry-after') ?? '');
  if (Number.isFinite(after) && after > 0 && after <= 3600) return after;

  const reset = Number(headers?.get('ratelimit-reset') ?? '');
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  const seconds = Math.ceil(reset - Date.now() / 1000);
  return seconds > 0 && seconds <= 3600 ? seconds : undefined;
}

/* ───────────────────────────── sign-in ───────────────────────────── */

/** Ignite's single-use nonce (five minutes, plain text). */
export async function fetchIgniteNonce(options: IgniteTradingOptions = {}): Promise<string> {
  return await request('/api/auth/nonce', 'GET', { ...options, session: null }, undefined, 'text') as string;
}

/**
 * The domains Ignite will accept on line 1.
 *
 * Their verifier checks the domain against its own site hosts and answers
 * `domain_mismatch` for anything else — so this is the venue's list, not
 * ours, and naming our own wallet here fails every login.
 *
 * Ignite confirmed what it checks (2026-12-10): the domain line, that the
 * address line matches the `address` sent to /api/auth/verify, the nonce
 * (single use, from GET /api/auth/nonce), and Expiration Time when the
 * message carries one. The URI line is not checked. `signInToIgnite` puts
 * one address string in both places, so the two cannot disagree.
 */
export const IGNITE_SIWE_DOMAINS: readonly string[] = ['ignite.trade', 'www.ignite.trade'];
export const IGNITE_SIWE_DOMAIN = 'ignite.trade';
export const IGNITE_SIWE_URI = 'https://ignite.trade';
/** The statement from Ignite's own example, which names the venue being
 *  signed in to — the user sees this line in the wallet's prompt. */
export const IGNITE_SIWE_STATEMENT = 'Sign in to Ignite DEX with your Thanos Wallet.';
/** Ignite's nonce lives five minutes; the message says the same. */
export const IGNITE_SIWE_TTL_MS = 5 * 60 * 1000;

export interface SiweMessageInput {
  readonly domain?: string;
  readonly address: string;
  readonly uri?: string;
  readonly chainId: number;
  readonly nonce: string;
  readonly issuedAt?: string;
  readonly expirationTime?: string;
  readonly statement?: string;
}

/**
 * The exact EIP-4361 text to sign.
 *
 * Built here rather than taken from a server: the user is about to sign it,
 * so the wallet must be the one that decides what it says. Ignite verifies
 * the domain and address against its own expectations, and a mismatch is a
 * refusal (domain_mismatch / address_mismatch), not a silent downgrade.
 */
export function buildSiweMessage(input: SiweMessageInput): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(input.address)) {
    throw new Error(`Not an EVM address: ${String(input.address)}`);
  }
  const domain = input.domain ?? IGNITE_SIWE_DOMAIN;
  // Refused here rather than by the venue: a message naming anything else
  // is rejected with domain_mismatch after the user has already signed it.
  if (!IGNITE_SIWE_DOMAINS.includes(domain)) {
    throw new Error(
      `Ignite will not accept a sign-in message for "${domain}" — line 1 must name one of ${IGNITE_SIWE_DOMAINS.join(', ')}`,
    );
  }
  if (!input.nonce) throw new Error('Ignite sign-in needs the nonce it issued');

  const statement = input.statement ?? IGNITE_SIWE_STATEMENT;
  const issuedAtMs = input.issuedAt ? Date.parse(input.issuedAt) : Date.now();
  const issuedAt = input.issuedAt ?? new Date(issuedAtMs).toISOString();
  const expirationTime = input.expirationTime ?? new Date(issuedAtMs + IGNITE_SIWE_TTL_MS).toISOString();

  // LF line endings, no trailing newline — the server checks the exact text
  // the signature covers.
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    input.address,
    '',
    statement,
    '',
    `URI: ${input.uri ?? IGNITE_SIWE_URI}`,
    'Version: 1',
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expirationTime}`,
  ].join('\n');
}

/** Exchange a signed SIWE message for an eight-hour bearer session. */
export async function verifyIgniteSiwe(
  input: { address: string; message: string; signature: string },
  options: IgniteTradingOptions = {},
): Promise<IgniteSession> {
  const body = await request('/api/auth/verify', 'POST', { ...options, session: null }, {
    address: input.address,
    message: input.message,
    signature: input.signature,
  });
  const o = asRecord(body, 'Session');
  const token = text(o, 'sessionToken', 'Session');
  const eightHours = Date.now() + 8 * 60 * 60 * 1000;
  return { token, expiresAt: expiryFromJwt(token, eightHours), address: input.address };
}

/**
 * The whole sign-in, given something that can sign a message.
 *
 * `signMessage` is the wallet's own signer — the key never comes near this
 * module.
 */
export async function signInToIgnite(
  input: {
    address: string;
    /** Defaults to Ignite's own host, the only thing their verifier takes. */
    domain?: string;
    uri?: string;
    chainId: number;
    signMessage: (message: string) => Promise<string>;
    statement?: string;
  },
  options: IgniteTradingOptions = {},
): Promise<IgniteSession> {
  const nonce = await fetchIgniteNonce(options);
  const message = buildSiweMessage({
    domain: input.domain,
    address: input.address,
    uri: input.uri,
    chainId: input.chainId,
    nonce,
    statement: input.statement,
  });
  const signature = await input.signMessage(message);
  if (!/^0x[0-9a-fA-F]+$/.test(signature)) throw new SwapResponseInvalid('The wallet returned no signature');
  return verifyIgniteSiwe({ address: input.address, message, signature }, options);
}

/* ───────────────────────────── account ───────────────────────────── */

export async function fetchIgniteMarkets(options: IgniteTradingOptions = {}): Promise<IgniteMarket[]> {
  const body = await request('/v1/markets', 'GET', options);
  const list = Array.isArray(body) ? body : (body as { markets?: unknown }).markets;
  if (!Array.isArray(list)) throw new SwapResponseInvalid('Markets response was not an array');
  return list.map(parseMarket);
}

export async function fetchIgnitePortfolio(address: string, options: IgniteTradingOptions = {}): Promise<IgnitePortfolio> {
  requireSession(options);
  const body = await request(`/v1/portfolio/${encodeURIComponent(address)}`, 'GET', options);
  return parsePortfolio(body);
}

export async function fetchIgniteOrders(options: IgniteTradingOptions = {}): Promise<IgniteOrder[]> {
  requireSession(options);
  const body = await request('/v1/orders', 'GET', options);
  const list = (asRecord(body, 'Orders').orders);
  if (!Array.isArray(list)) throw new SwapResponseInvalid('Orders response had no orders array');
  return list.map(parseOrder);
}

/**
 * Place an order.
 *
 * The draft is checked against the market first; `clientOrderId` makes a
 * retry safe, and Ignite remembers it permanently, so the SAME draft must be
 * retried with the SAME key and a new order must carry a new one.
 */
export async function placeIgniteOrder(
  draft: OrderDraft,
  market: IgniteMarket | null,
  options: IgniteTradingOptions = {},
): Promise<IgniteOrderResult> {
  requireSession(options);
  const problems = validateOrderDraft(draft, market);
  if (problems.length) throw new IgniteTradingError(problems[0], 'INVALID_ORDER', 0, problems.join(' '));

  const body: Record<string, unknown> = {
    market: draft.market,
    side: draft.side,
    type: draft.type,
    clientOrderId: draft.clientOrderId,
    timeInForce: draft.timeInForce ?? 'GTC',
  };
  if (draft.size) body.size = toWireNumber(draft.size, 'The size');
  if (draft.quoteAmount) body.quoteAmount = toWireNumber(draft.quoteAmount, 'The quote amount');
  if (draft.price) body.price = toWireNumber(draft.price, 'The price');
  if (draft.postOnly) body.postOnly = true;

  return parseOrderResult(await request('/v1/orders', 'POST', options, body));
}

/** Cancel one order. */
export async function cancelIgniteOrder(orderId: string, options: IgniteTradingOptions = {}): Promise<void> {
  requireSession(options);
  await request(`/v1/orders/${encodeURIComponent(orderId)}`, 'DELETE', options);
}

/** Cancel every open order this wallet has, and say which ones went. */
export async function cancelAllIgniteOrders(options: IgniteTradingOptions = {}): Promise<string[]> {
  requireSession(options);
  const body = asRecord(await request('/v1/orders', 'DELETE', options), 'CancelAll');
  if (!Array.isArray(body.cancelled)) throw new SwapResponseInvalid('Cancel-all response had no cancelled array');
  return body.cancelled.map(o => text(asRecord(o, 'Cancelled'), 'id', 'Cancelled'));
}

function requireSession(options: IgniteTradingOptions): void {
  if (!isSessionLive(options.session ?? null)) {
    throw new IgniteTradingError('Sign in to Ignite first.', 'UNAUTHORIZED', 401);
  }
}

/* ───────────────────────────── reachability ───────────────────────────── */

/**
 * What a client can conclude about reaching the venue.
 *
 * Kept apart deliberately: "your region is blocked" and "this browser was
 * not allowed to read the reply" are different facts with different
 * remedies, and showing one in place of the other sends the user chasing
 * the wrong thing.
 */
export type IgniteReachVerdict =
  /** Ignite answered and will deal with this caller. */
  | 'ok'
  /** Ignite answered: this location may not trade (451). */
  | 'restricted'
  /** Something answered, but the caller was not allowed to read it — a
   *  browser with no access-control-allow-origin for this host. */
  | 'cors'
  /** Nothing answered at all. */
  | 'offline'
  /** Reachable, and asking us to wait: a restart (503, or a 502 before
   *  Ignite's CORS update lands) or a rate limit. It says how long in
   *  Retry-After, so a caller re-asks instead of declaring trading shut. */
  | 'busy'
  /** Ignite is reachable and unwell in a way waiting will not fix. */
  | 'down';

/**
 * Turn a failed probe into a verdict.
 *
 * `answered` is what a second, opaque request found out: true means a reply
 * exists that we were not allowed to read. A caller with no way to ask that
 * question (anything that is not a browser) passes false, and a dead
 * connection is then reported as what it is.
 */
export function classifyReachFailure(error: unknown, answered: boolean): IgniteReachVerdict {
  if (error instanceof IgniteUnavailable) {
    switch (error.code) {
      case 'RESTRICTED_JURISDICTION': return 'restricted';
      case 'NETWORK':
      case 'TIMEOUT': return answered ? 'cors' : 'offline';
      /* A restart or a rate limit is "ask again in a moment", and Ignite
         says how long. The caller re-probes rather than telling the user
         trading is closed. */
      case 'RESTARTING':
      case 'RATE_LIMITED': return 'busy';
      default: return 'down';
    }
  }
  // Only an auth-shaped refusal counts as "reachable and usable": a 401 or
  // a 403 means the venue is there and wants a session, which the user can
  // supply. Anything else — a 503 pause, a 5xx, an unexpected 404 — means
  // the probe did not get what it asked for, and offering a sign-in button
  // would be a promise the venue has not made.
  if (error instanceof IgniteTradingError) {
    return error.status === 401 || error.status === 403 ? 'ok' : 'down';
  }
  return 'down';
}

/* ───────────────────────────── wording ───────────────────────────── */

/**
 * A refusal in words a user can act on.
 *
 * Every code here is one Ignite documents. The ones about money
 * (INSUFFICIENT_BALANCE, LAX_PROVENANCE_REQUIRED, CUSTODY_HOLD) say what to
 * do next, because on a custodial venue the user cannot inspect the ledger
 * themselves.
 */
export function describeTradingError(e: unknown): string {
  if (e instanceof IgniteTradingError) {
    switch (e.code) {
      case 'UNAUTHORIZED': return 'Sign in to Ignite first.';
      case 'FORBIDDEN': return 'Ignite would not allow this account to trade.';
      case 'INSUFFICIENT_BALANCE': return 'Not enough balance in your Ignite account for this order.';
      case 'LAX_PROVENANCE_REQUIRED':
        return 'Ignite only trades LAX traceable to this market’s contract. Yours came from somewhere else.';
      case 'CUSTODY_HOLD':
        return 'Ignite has placed a custody hold on this account. Only Ignite can lift it — contact their support.';
      case 'SETTLEMENT_FAILED': return 'Ignite accepted the order but could not settle it.';
      case 'MARKET_NOT_TRADING':
      case 'MARKET_PRE_OPEN': return 'This market is not trading right now.';
      case 'MARKET_NOT_FOUND': return 'Ignite does not list this market.';
      case 'ORDER_BELOW_MIN_SIZE': return 'That order is below this market’s minimum size.';
      case 'ORDER_ABOVE_MAX_SIZE': return 'That order is above this market’s maximum size.';
      case 'SIZE_STEP': return 'That size has more precision than this market accepts.';
      case 'PRICE_TICK': return 'That price has more precision than this market accepts.';
      case 'PRICE_OUT_OF_BAND': return 'That price is too far from the market to be accepted.';
      case 'SELL_DISABLED': return 'Selling is switched off on this market.';
      case 'NO_LIQUIDITY': return 'There is nothing on the book to fill this order.';
      case 'QUOTE_AMOUNT_TOO_SMALL': return 'That amount is too small to buy anything here.';
      case 'ASSET_HALTED': return 'Trading in this asset is halted.';
      case 'ORDER_NOT_FOUND': return 'That order is no longer open.';
      case 'OPERATIONAL_PAUSED':
      case 'SERVICE_UNAVAILABLE':
        return 'Ignite has paused trading. Nothing was placed.';
      case 'STALE_TERMS_VERSION': return 'Ignite has new terms to accept before trading.';
      // The 401s from /api/auth/verify. Each says what the user can do,
      // because "sign-in failed" leaves them pressing the same button.
      case 'signature_mismatch':
        return 'That signature did not match this wallet. Check the account and try again.';
      case 'address_mismatch':
        return 'A different account signed the message than the one it names. Try again.';
      case 'message_expired':
      case 'nonce_expired':
        return 'The sign-in expired after five minutes. Try again.';
      case 'nonce_invalid':
      case 'nonce_missing':
        return 'That sign-in code was used or replaced. Try again.';
      case 'malformed_message':
        return 'Ignite could not read the sign-in message. That is a bug in the wallet — please report it.';
      case 'domain_mismatch':
        return 'Ignite rejected the site name in the sign-in message. That is a bug in the wallet — please report it.';
      case 'INVALID_ORDER':
      case 'VALIDATION_ERROR':
      case 'BAD_REQUEST': return e.detail || e.message;
      default: return e.detail || e.message;
    }
  }
  return '';
}

/**
 * What the matching engine said when it took the order and then refused it
 * — an HTTP 200 with `accepted: false`, which is easy to read as success.
 */
export function describeOrderRejection(result: IgniteOrderResult): string | null {
  if (result.accepted && result.status !== 'rejected') return null;
  switch (result.rejectCode) {
    case 'POST_ONLY_WOULD_CROSS': return 'That price would have taken from the book, and this order was post-only.';
    case 'FOK_NOT_FILLED': return 'There was not enough on the book to fill it all at once, so nothing was filled.';
    case 'INVALID_ORDER': return result.rejectReason || 'Ignite rejected the order.';
    default: return result.rejectReason || 'Ignite rejected the order.';
  }
}
