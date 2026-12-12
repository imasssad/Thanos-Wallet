/**
 * The trading half of Ignite. These tests care about the places where being
 * wrong costs the user money: a size that changes in transit, an order
 * placed twice, LAX the venue will not spend, and a rejection that arrives
 * dressed as an HTTP 200.
 */
import { describe, expect, it, vi } from 'vitest';
import { InvalidAmount } from '../swaps/amount';
import { IgniteUnavailable } from '../swaps/ignite-market-data';
import { describeIgniteError } from '../swaps/ignite-routes';
import {
  classifyReachFailure,
  fetchIgniteMarkets,
  retryAfterSeconds,
  IGNITE_SIWE_DOMAIN,
  IGNITE_SIWE_DOMAINS,
  IgniteTradingError,
  buildSiweMessage,
  cancelAllIgniteOrders,
  describeOrderRejection,
  describeTradingError,
  fetchIgniteNonce,
  fetchIgnitePortfolio,
  isMultipleOf,
  isSessionLive,
  placeIgniteOrder,
  IGNITE_BROWSER_ORIGINS,
  igniteAllowsBrowserOrigin,
  signInToIgnite,
  spendableLaxBalance,
  toWireNumber,
  unspendableLaxBalances,
  validateOrderDraft,
  type IgniteMarket,
  type IgnitePortfolio,
  type IgniteSession,
} from '../swaps/ignite-trading';

const LAX_CONTRACT = '0x29147bEbb1C49C3a54aA464137611FE708886df3';

const MARKET: IgniteMarket = {
  symbol: 'LAX_USDC', type: 'spot', status: 'active', tradingEnabled: true,
  takerFeeBps: 10, makerFeeBps: 0,
  tickSize: '0.0001', sizeStep: '0.01', minOrderSize: '1', maxOrderSize: '1000',
  chainId: 9005, laxTokenAddress: LAX_CONTRACT,
  change24h: null, markPrice: null,
};

const SESSION: IgniteSession = { token: 'tok', expiresAt: Date.now() + 3_600_000, address: '0x'.padEnd(42, 'a') };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('toWireNumber', () => {
  it('passes values a double carries exactly', () => {
    expect(toWireNumber('0.1')).toBe(0.1);
    expect(toWireNumber('1000.25')).toBe(1000.25);
    expect(toWireNumber('0.10')).toBe(0.1);
  });

  it('refuses a value that would change in transit', () => {
    // 18 significant decimals: a double cannot hold this, and Ignite's API
    // takes JSON numbers, so the only safe answer is to refuse.
    expect(() => toWireNumber('0.123456789012345678', 'The size')).toThrow(InvalidAmount);
  });

  it('refuses anything that is not a decimal amount', () => {
    expect(() => toWireNumber('1e18')).toThrow(InvalidAmount);
    expect(() => toWireNumber('abc')).toThrow(InvalidAmount);
  });
});

describe('isMultipleOf', () => {
  it('is exact, not floating point', () => {
    expect(isMultipleOf('0.3', '0.1')).toBe(true);   // 0.3 / 0.1 is 2.9999… in a double
    expect(isMultipleOf('0.35', '0.1')).toBe(false);
    expect(isMultipleOf('10', '0.01')).toBe(true);
  });
});

describe('validateOrderDraft', () => {
  const base = { market: 'LAX_USDC', side: 'buy', type: 'limit', clientOrderId: 'k1' } as const;

  it('accepts an order that respects the market', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1.0044' }, MARKET)).toEqual([]);
  });

  it('catches the market constraints before the venue has to', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1.00445' }, MARKET))
      .toContain('The price must be a multiple of 0.0001.');
    expect(validateOrderDraft({ ...base, size: '10.005', price: '1.0044' }, MARKET))
      .toContain('The size must be a multiple of 0.01.');
    expect(validateOrderDraft({ ...base, size: '0.5', price: '1.0044' }, MARKET))
      .toContain('The smallest order on LAX_USDC is 1.');
    expect(validateOrderDraft({ ...base, size: '2000', price: '1.0044' }, MARKET))
      .toContain('The largest order on LAX_USDC is 1000.');
  });

  it('refuses a limit order with no price, and a sell funded by quote', () => {
    expect(validateOrderDraft({ ...base, size: '10' }, MARKET)).toContain('A limit order needs a price.');
    expect(validateOrderDraft({ market: 'LAX_USDC', side: 'sell', type: 'market', quoteAmount: '5', clientOrderId: 'k' }, MARKET))
      .toContain('Only a buy can be funded by quote amount.');
  });

  it('refuses an order with no idempotency key', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1', clientOrderId: '' }, MARKET))
      .toContain('This order has no idempotency key.');
  });

  it('says so when the market is not trading', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1' }, { ...MARKET, tradingEnabled: false }))
      .toContain('LAX_USDC is not trading right now.');
  });
});

describe('LAX provenance', () => {
  const portfolio: IgnitePortfolio = {
    address: '0xabc', equity: '0', freeCollateral: '0',
    balances: [
      { asset: 'LAX', total: '100', available: '100', reserved: '0', chainId: 9005, tokenAddress: LAX_CONTRACT, provenance: 'chain' },
      { asset: 'LAX', total: '50', available: '50', reserved: '0', chainId: 1, tokenAddress: '0xbd79b7db', provenance: 'chain' },
      { asset: 'LAX', total: '7', available: '0', reserved: '0', chainId: null, tokenAddress: null, provenance: 'unresolved' },
      { asset: 'USDC', total: '20', available: '20', reserved: '0', chainId: 9005, tokenAddress: null, provenance: 'chain' },
    ],
  };

  it('spends only LAX proven against this market’s own contract', () => {
    const spendable = spendableLaxBalance(portfolio, MARKET);
    expect(spendable?.total).toBe('100');
  });

  it('matches the contract regardless of case', () => {
    const lower = { ...MARKET, laxTokenAddress: LAX_CONTRACT.toLowerCase() };
    expect(spendableLaxBalance(portfolio, lower)?.total).toBe('100');
  });

  it('never pools the other rows, and lists them as unspendable', () => {
    const left = unspendableLaxBalances(portfolio, MARKET);
    expect(left.map(b => b.total)).toEqual(['50', '7']);
  });

  it('has nothing spendable when the market names no LAX contract', () => {
    expect(spendableLaxBalance(portfolio, { ...MARKET, laxTokenAddress: null })).toBeNull();
  });
});

describe('the SIWE message', () => {
  const ADDRESS = '0x'.padEnd(42, 'b');

  /* Ignite's verifier reads line 1 and checks the domain against its own
     site hosts: anything else is domain_mismatch, discovered only after the
     user has signed. This test is the guard on that. */
  it('names Ignite on line 1, never this wallet', () => {
    const msg = buildSiweMessage({ address: ADDRESS, chainId: 9005, nonce: 'abc123' });
    const line1 = msg.split('\n')[0];
    expect(line1).toBe('ignite.trade wants you to sign in with your Ethereum account:');
    expect(line1.startsWith(`${IGNITE_SIWE_DOMAIN} wants you to sign in`)).toBe(true);
    expect(line1).not.toContain('thanos.fi');
  });

  it('refuses to build a message for a domain Ignite will not accept', () => {
    expect(() => buildSiweMessage({
      domain: 'thanos.fi', address: ADDRESS, chainId: 9005, nonce: 'n',
    })).toThrow(/line 1 must name/);
    for (const domain of IGNITE_SIWE_DOMAINS) {
      expect(() => buildSiweMessage({ domain, address: ADDRESS, chainId: 9005, nonce: 'n' })).not.toThrow();
    }
  });

  it('carries the fields Ignite checks, in the order its example shows', () => {
    const msg = buildSiweMessage({
      address: ADDRESS, chainId: 9005, nonce: 'abc123', issuedAt: '2026-12-09T10:00:00.000Z',
    });
    const lines = msg.split('\n');
    expect(lines[1]).toBe(ADDRESS);
    expect(lines[2]).toBe('');
    expect(lines[3]).toBe('Sign in to Ignite DEX with your Thanos Wallet.');
    expect(lines[4]).toBe('');
    expect(lines[5]).toBe('URI: https://ignite.trade');
    expect(lines[6]).toBe('Version: 1');
    expect(lines[7]).toBe('Chain ID: 9005');
    expect(lines[8]).toBe('Nonce: abc123');
    expect(lines[9]).toBe('Issued At: 2026-12-09T10:00:00.000Z');
    // Expiration Time must be in the FUTURE of the issue time, or the
    // verifier rejects the login it would otherwise accept.
    expect(lines[10]).toBe('Expiration Time: 2026-12-09T10:05:00.000Z');
  });

  it('is LF-terminated with no trailing newline', () => {
    const msg = buildSiweMessage({ address: ADDRESS, chainId: 9005, nonce: 'n' });
    expect(msg).not.toContain('\r');
    expect(msg.endsWith('\n')).toBe(false);
  });

  it('refuses to build a message with no nonce, or for something that is not an address', () => {
    expect(() => buildSiweMessage({ address: ADDRESS, chainId: 9005, nonce: '' })).toThrow(/nonce/);
    expect(() => buildSiweMessage({ address: 'litho1xyz', chainId: 9005, nonce: 'n' }))
      .toThrow(/Not an EVM address/);
  });
});

describe('sign-in', () => {

  it('signs the exact text it was handed, and keeps the session', async () => {
    const address = '0x'.padEnd(42, 'c');
    let signed = '';
    const fetchImpl = vi.fn(async (url: string, _init?: { body?: string }) => {
      if (url.endsWith('/api/auth/nonce')) return jsonResponse('nonce-42');
      return jsonResponse({ sessionToken: 'session-token' });
    });
    const session = await signInToIgnite({
      address, chainId: 9005,
      signMessage: async (m) => { signed = m; return '0xdeadbeef'; },
    }, { fetchImpl: fetchImpl as never });

    expect(signed.split('\n')[0]).toBe('ignite.trade wants you to sign in with your Ethereum account:');
    expect(signed).toContain('Nonce: nonce-42');
    expect(session.token).toBe('session-token');
    expect(session.address).toBe(address);
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    // The verify call carries the same message that was signed.
    const body = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body)) as { message: string; address: string };
    expect(body.message).toBe(signed);
    // Ignite checks that the address line matches the address sent beside
    // it (confirmed 2026-12-10), so the two must be the same string.
    expect(signed.split('\n')[1]).toBe(address);
    expect(body.address).toBe(address);
  });

  it('refuses a wallet that returns no signature', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('n'));
    await expect(signInToIgnite({
      address: '0x'.padEnd(42, 'd'), chainId: 9005,
      signMessage: async () => '',
    }, { fetchImpl: fetchImpl as never })).rejects.toThrow(/no signature/);
  });

  it('reads a nonce as text, not JSON', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('plain-nonce'));
    await expect(fetchIgniteNonce({ fetchImpl: fetchImpl as never })).resolves.toBe('plain-nonce');
  });

  it('treats an expired session as no session', () => {
    expect(isSessionLive({ ...SESSION, expiresAt: Date.now() - 1 })).toBe(false);
    expect(isSessionLive({ ...SESSION, expiresAt: Date.now() + 30_000 })).toBe(false); // inside the slack
    expect(isSessionLive(SESSION)).toBe(true);
    expect(isSessionLive(null)).toBe(false);
  });
});

describe('placing orders', () => {
  it('sends the idempotency key and the numbers it validated', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: { body?: string }) => jsonResponse({
      accepted: true, orderId: 'o1', status: 'filled', filledSize: 10, fills: [],
    }));
    const result = await placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '10', price: '1.0044', clientOrderId: 'key-1' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    );
    const sent = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(sent).toMatchObject({ market: 'LAX_USDC', side: 'buy', type: 'limit', size: 10, price: 1.0044, clientOrderId: 'key-1', timeInForce: 'GTC' });
    expect(result.orderId).toBe('o1');
    expect(result.filledSize).toBe('10');
  });

  it('never reaches the network with an order the market would refuse', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '0.5', price: '1.0044', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(IgniteTradingError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses to place anything without a live session', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'market', quoteAmount: '5', clientOrderId: 'k' },
      MARKET,
      { session: null, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(/Sign in to Ignite first/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('carries the venue’s own code out of a 400', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(
      { error: 'LAX origin not proven', code: 'LAX_PROVENANCE_REQUIRED' }, 400));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'sell', type: 'limit', size: '10', price: '1', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toMatchObject({ code: 'LAX_PROVENANCE_REQUIRED', status: 400 });
  });

  it('reports a geo block as unavailable, not as a refusal to act on', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 'RESTRICTED_JURISDICTION' }, 451));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '10', price: '1', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(IgniteUnavailable);
  });
});

describe('reading the account', () => {
  it('prefers the exact ledger strings over the numbers beside them', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      address: '0xabc', equity: 1.5, freeCollateral: 1.5,
      balances: [{
        asset: 'LAX', amount: 0.30000000000000004, total: 0.30000000000000004, reserved: 0,
        available: 0.1, amountExact: '0.3', availableExact: '0.1',
        chainId: 9005, tokenAddress: LAX_CONTRACT, provenance: 'chain',
      }],
    }));
    const p = await fetchIgnitePortfolio('0xabc', { session: SESSION, fetchImpl: fetchImpl as never });
    expect(p.balances[0].total).toBe('0.3');
    expect(p.balances[0].available).toBe('0.1');
  });

  it('rebuilds an amount from the fixed-18 integer when that is all there is', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      address: '0xabc', equity: 0, freeCollateral: 0,
      balances: [{
        asset: 'USDC', total: 1.23, reserved: 0, available: 1.23,
        amountRaw: '1230000000000000000', availableRaw: '1230000000000000000',
        chainId: null, tokenAddress: null, provenance: 'pooled',
      }],
    }));
    const p = await fetchIgnitePortfolio('0xabc', { session: SESSION, fetchImpl: fetchImpl as never });
    expect(p.balances[0].total).toBe('1.23');
  });

  it('lists the orders a cancel-all actually cancelled', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      cancelled: [{ id: 'a', market: 'LAX_USDC', status: 'cancelled' }, { id: 'b', market: 'LAX_USDC', status: 'cancelled' }],
      count: 2,
    }));
    await expect(cancelAllIgniteOrders({ session: SESSION, fetchImpl: fetchImpl as never })).resolves.toEqual(['a', 'b']);
  });
});

/* Ignite answers CORS for two origins (confirmed and checked live on
   2026-12-10). CORS compares origins exactly, so this must too: a near
   miss that passed here would show a sign-in button the browser then
   cannot use. */
/* Ignite's answers of 2026-12-11: change24h is a percentage on
   /v1/markets, null where it has no 24h reference price, and markPrice
   covers a market with no recent trade (the tickers route lists only
   markets traded in the last 24 hours). */
describe('what a market says about itself', () => {
  const marketBody = (extra: Record<string, unknown>) => ({
    symbol: 'LITHO_USDC', type: 'spot', status: 'active', tradingEnabled: true,
    takerFeeBps: 30, makerFeeBps: 0, tickSize: '0.0001', sizeStep: '0.01',
    minOrderSize: '1', maxOrderSize: '1000', chainId: 1,
    laxTokenAddress: '0xbd79b7db6f70979df7f4124e161eb3586085d140', ...extra,
  });
  const read = async (extra: Record<string, unknown>) => {
    const fetchImpl = vi.fn(async () => jsonResponse([marketBody(extra)]));
    const [m] = await fetchIgniteMarkets({ session: SESSION, fetchImpl: fetchImpl as never });
    return m;
  };

  it('keeps the 24h change, in both directions', async () => {
    expect((await read({ change24h: 4.21 })).change24h).toBe(4.21);
    expect((await read({ change24h: -6.5 })).change24h).toBe(-6.5);
    // Zero is a real answer — the market did not move.
    expect((await read({ change24h: 0 })).change24h).toBe(0);
  });

  it('keeps "no 24h reference" apart from "no change"', async () => {
    // Null, absent, or a shape we cannot read: all mean unknown, and the
    // screens leave the row out rather than printing 0%.
    expect((await read({ change24h: null })).change24h).toBeNull();
    expect((await read({})).change24h).toBeNull();
    expect((await read({ change24h: 'oops' })).change24h).toBeNull();
    expect((await read({ change24h: Number.NaN })).change24h).toBeNull();
  });

  it('keeps markPrice exactly, for the markets tickers does not list', async () => {
    expect((await read({ markPrice: '6.80272' })).markPrice).toBe('6.80272');
    expect((await read({})).markPrice).toBeNull();
  });
});

describe('browser origins Ignite accepts', () => {
  it('accepts the two it named', () => {
    expect(igniteAllowsBrowserOrigin('https://thanos.fi')).toBe(true);
    expect(igniteAllowsBrowserOrigin('https://devapp.thanos.fi')).toBe(true);
    expect(IGNITE_BROWSER_ORIGINS).toHaveLength(2);
  });

  it('refuses everything that is not exactly one of them', () => {
    for (const origin of [
      'http://thanos.fi',                 // plain http is another origin
      'https://www.thanos.fi',            // so is a subdomain
      'https://thanos.fi:8443',           // and a port
      'https://thanos.fi.evil.example',
      'https://evil.example',
      'http://localhost:3000',
      'null', '', null, undefined,
    ]) {
      expect(igniteAllowsBrowserOrigin(origin)).toBe(false);
    }
  });

  it('tolerates the casing and trailing slash a caller might hand it', () => {
    expect(igniteAllowsBrowserOrigin('HTTPS://Thanos.fi/')).toBe(true);
  });
});

describe('reach verdicts', () => {
  /* The distinction this exists for: today a browser cannot read Ignite's
     replies at all, and the wallet must not report that as "your region is
     blocked" — nor the reverse once Ignite serves our origin. */
  it('tells an unreadable reply apart from a dead connection', () => {
    const network = new IgniteUnavailable('x', 'NETWORK');
    expect(classifyReachFailure(network, true)).toBe('cors');
    expect(classifyReachFailure(network, false)).toBe('offline');
    const timeout = new IgniteUnavailable('x', 'TIMEOUT');
    expect(classifyReachFailure(timeout, true)).toBe('cors');
    expect(classifyReachFailure(timeout, false)).toBe('offline');
  });

  it('never calls a geo block a CORS problem', () => {
    const geo = new IgniteUnavailable('x', 'RESTRICTED_JURISDICTION');
    expect(classifyReachFailure(geo, true)).toBe('restricted');
    expect(classifyReachFailure(geo, false)).toBe('restricted');
  });

  it('treats an auth refusal as reachable, and anything else as not usable', () => {
    expect(classifyReachFailure(new IgniteTradingError('x', 'UNAUTHORIZED', 401), false)).toBe('ok');
    expect(classifyReachFailure(new IgniteTradingError('x', 'FORBIDDEN', 403), false)).toBe('ok');
    // A pause is not an invitation to sign in.
    expect(classifyReachFailure(new IgniteTradingError('x', 'SERVICE_UNAVAILABLE', 503), false)).toBe('down');
    expect(classifyReachFailure(new IgniteTradingError('x', 'INTERNAL_ERROR', 500), false)).toBe('down');
    expect(classifyReachFailure(new IgniteTradingError('x', 'NOT_FOUND', 404), false)).toBe('down');
    // status 0 is our own local refusal, not something the venue said.
    expect(classifyReachFailure(new IgniteTradingError('x', 'INVALID_ORDER', 0), false)).toBe('down');
  });

  /* A rate limit and a restart are "wait", and Ignite says how long
     (Retry-After: 1 on the proxy's burst 429, 5 on a restart — their note,
     2026-12-11). Calling those `down` told the user trading was closed when
     one second would have fixed it. Anything waiting cannot fix is still
     `down`. */
  it('reports a rate limit and a restart as busy, and a real fault as down', () => {
    expect(classifyReachFailure(new IgniteUnavailable('x', 'RATE_LIMITED', 1), false)).toBe('busy');
    expect(classifyReachFailure(new IgniteUnavailable('x', 'RESTARTING', 5), false)).toBe('busy');
    expect(classifyReachFailure(new IgniteUnavailable('x', 'SERVER_ERROR'), false)).toBe('down');
    expect(classifyReachFailure(new Error('something else'), false)).toBe('down');
  });

  it('reads the wait Ignite asked for, and refuses a nonsensical one', () => {
    const h = (v: Record<string, string>) => ({ get: (n: string) => v[n.toLowerCase()] ?? null });
    // Seconds, as Ignite sends them.
    expect(retryAfterSeconds(h({ 'retry-after': '1' }))).toBe(1);
    expect(retryAfterSeconds(h({ 'retry-after': '5' }))).toBe(5);
    // RateLimit-Reset is a UNIX TIME. Read as a duration it would park the
    // screen for fifty thousand years, so it is converted, and only used
    // when Retry-After is absent.
    const inTen = Math.floor(Date.now() / 1000) + 10;
    expect(retryAfterSeconds(h({ 'ratelimit-reset': String(inTen) }))).toBeLessThanOrEqual(10);
    expect(retryAfterSeconds(h({ 'ratelimit-reset': String(inTen) }))).toBeGreaterThan(0);
    expect(retryAfterSeconds(h({ 'retry-after': '2', 'ratelimit-reset': String(inTen) }))).toBe(2);
    // A reset already past, an absurd wait, or nothing at all: no hint.
    expect(retryAfterSeconds(h({ 'ratelimit-reset': '1' }))).toBeUndefined();
    expect(retryAfterSeconds(h({ 'retry-after': '99999' }))).toBeUndefined();
    expect(retryAfterSeconds(h({}))).toBeUndefined();
    expect(retryAfterSeconds(undefined)).toBeUndefined();
  });
});

describe('wording', () => {
  /* Each of these reaches the user as a different situation: a region they
     cannot trade from, a venue asking them to slow down, a pause, and a
     hold only Ignite can lift. Collapsing any pair of them into one
     sentence would leave someone retrying something that cannot work. */
  it('keeps 451, 429, 503 and a custody hold apart', () => {
    const geo = describeIgniteError(new IgniteUnavailable('no', 'RESTRICTED_JURISDICTION'));
    const busy = describeIgniteError(new IgniteUnavailable('no', 'RATE_LIMITED', 30));
    const paused = describeTradingError(new IgniteTradingError('x', 'SERVICE_UNAVAILABLE', 503));
    const hold = describeTradingError(new IgniteTradingError('x', 'CUSTODY_HOLD', 400));

    expect(geo).toMatch(/not available in this location/);
    expect(busy).toMatch(/try again in 30s/);
    expect(paused).toMatch(/paused trading/);
    expect(hold).toMatch(/custody hold/);
    expect(new Set([geo, busy, paused, hold]).size).toBe(4);
  });

  /* 503 is a restart, which Ignite answers with Retry-After: 5, and a 502
     is the same thing until their CORS update lands. Both now carry the
     wait instead of reading as a flat refusal. */
  it('treats a 503 and a 502 as a restart, with the wait Ignite asked for', async () => {
    for (const status of [503, 502] as const) {
      const fetchImpl = vi.fn(async () => jsonResponse({}, status, { 'retry-after': '5' }));
      const err = await placeIgniteOrder(
        { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '10', price: '1', clientOrderId: 'k' },
        MARKET,
        { session: SESSION, fetchImpl: fetchImpl as never },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IgniteUnavailable);
      expect((err as IgniteUnavailable).code).toBe('RESTARTING');
      expect((err as IgniteUnavailable).retryAfterSeconds).toBe(5);
    }
  });

  it('keeps a deliberate pause apart from a restart, on the same status', async () => {
    // 503 with Ignite's own code is a pause it chose, not a restart: saying
    // "try again in 5s" would be a promise the venue never made.
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 'OPERATIONAL_PAUSED' }, 503));
    const err = await fetchIgniteMarkets({ session: SESSION, fetchImpl: fetchImpl as never })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IgniteTradingError);
    expect((err as IgniteTradingError).code).toBe('OPERATIONAL_PAUSED');
    expect(describeTradingError(err)).toMatch(/paused trading/);
  });

  it('assumes a five-second wait on a restart that names none', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 503));
    const err = await fetchIgniteMarkets({ session: SESSION, fetchImpl: fetchImpl as never })
      .catch((e: unknown) => e);
    expect((err as IgniteUnavailable).code).toBe('RESTARTING');
    expect((err as IgniteUnavailable).retryAfterSeconds).toBe(5);
  });

  it('gives every login refusal its own sentence', () => {
    const codes = [
      'signature_mismatch', 'address_mismatch', 'message_expired', 'nonce_expired',
      'nonce_invalid', 'nonce_missing', 'malformed_message', 'domain_mismatch',
    ];
    const said = codes.map(c => describeTradingError(new IgniteTradingError('x', c, 401)));
    for (const sentence of said) expect(sentence.length).toBeGreaterThan(10);
    // The two that are our bug, not the user's, say so.
    expect(describeTradingError(new IgniteTradingError('x', 'domain_mismatch', 401))).toMatch(/bug in the wallet/);
    expect(describeTradingError(new IgniteTradingError('x', 'malformed_message', 401))).toMatch(/bug in the wallet/);
    // And the expiry pair tells the user the one thing that helps.
    expect(describeTradingError(new IgniteTradingError('x', 'nonce_expired', 401))).toMatch(/Try again/);
  });

  it('explains the LAX provenance refusal in terms a user can act on', () => {
    const msg = describeTradingError(new IgniteTradingError('no', 'LAX_PROVENANCE_REQUIRED', 400));
    expect(msg).toContain('came from somewhere else');
  });

  it('catches a rejection that arrived as a 200', () => {
    expect(describeOrderRejection({
      accepted: false, orderId: 'o', status: 'rejected', filledSize: '0', fills: [],
      clientOrderId: null, rejectCode: 'POST_ONLY_WOULD_CROSS', rejectReason: null,
    })).toContain('post-only');
    expect(describeOrderRejection({
      accepted: true, orderId: 'o', status: 'filled', filledSize: '1', fills: [],
      clientOrderId: null, rejectCode: null, rejectReason: null,
    })).toBeNull();
  });
});
