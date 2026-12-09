import { describe, it, expect } from 'vitest';
import {
  IGNITE_API_BASE,
  IgniteUnavailable,
  fetchIgniteOrderbook,
  fetchIgnitePairs,
  fetchIgniteTickers,
  igniteTickerId,
  quoteFromBook,
  quoteIgniteSwap,
  type IgniteFetch,
  type IgniteOrderbook,
} from '../swaps/ignite-market-data';
import { SwapResponseInvalid } from '../swaps/validate';

/**
 * Ignite has no quote endpoint, so the price the user sees is one this file
 * computes from the order book. There is no server to check it against: if
 * the walk is wrong, the wallet shows a price nobody can get and the user
 * finds out after signing. Hence the arithmetic is pinned exactly, including
 * the direction every division rounds.
 *
 * Shapes follow docs/integrations/IGNITE-market-data-openapi.json.
 */

const book = (bids: Array<[string, string]>, asks: Array<[string, string]>): IgniteOrderbook =>
  ({ tickerId: 'LAX_USDC', timestamp: '1700050000123', bids, asks }) as IgniteOrderbook;

/** One ask: 100 LAX at 2 USDC. */
const SIMPLE = book([['1.9', '100']], [['2', '100']]);

function fakeFetch(answers: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const urls: string[] = [];
  let i = 0;
  const fetchImpl: IgniteFetch = async (url) => {
    urls.push(url);
    const a = answers[Math.min(i++, answers.length - 1)];
    const status = a.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (n: string) => a.headers?.[n.toLowerCase()] ?? null },
      json: async () => a.body,
    };
  };
  return { urls, fetchImpl };
}

describe('pricing a swap from the book', () => {
  it('buys through one level at that level’s price', () => {
    const q = quoteFromBook(SIMPLE, 'buy', '50');
    expect(q.spend).toBe('50');       // 50 USDC in
    expect(q.receive).toBe('25');     // at 2 USDC per LAX
    expect(q.price).toBe('2');
    expect(q.worstPrice).toBe('2');
    expect(q.levels).toBe(1);
    expect(q.complete).toBe(true);
  });

  it('reports the rate in the direction the user is trading', () => {
    // Buying LAX with USDC at 2 USDC each: the market price is 2 (quote per
    // base), but what the screen must say is "1 USDC buys 0.5 LAX".
    const buy = quoteFromBook(SIMPLE, 'buy', '50');
    expect(buy.price).toBe('2');
    expect(buy.unitRate).toBe('0.5');
    // Selling, the two agree: 1 LAX gets 1.9 USDC.
    const sell = quoteFromBook(SIMPLE, 'sell', '10');
    expect(sell.price).toBe('1.9');
    expect(sell.unitRate).toBe('1.9');
  });

  it('sells into the bids', () => {
    const q = quoteFromBook(SIMPLE, 'sell', '10');
    expect(q.spend).toBe('10');       // 10 LAX in
    expect(q.receive).toBe('19');     // at 1.9 USDC each
    expect(q.price).toBe('1.9');
  });

  it('walks deeper levels and reports the worst price touched', () => {
    // 10 LAX at 2, then 10 at 2.5: 20 USDC buys the first level, 25 the next.
    const deep = book([['1', '999']], [['2', '10'], ['2.5', '10']]);
    const q = quoteFromBook(deep, 'buy', '45');
    expect(q.receive).toBe('20');         // 10 + 10 LAX
    expect(q.levels).toBe(2);
    expect(q.worstPrice).toBe('2.5');     // the cap an IOC order must allow
    expect(q.price).toBe('2.25');         // 45 / 20, the average actually paid
    expect(q.complete).toBe(true);
  });

  it('says so when the book runs out instead of inventing the rest', () => {
    const q = quoteFromBook(SIMPLE, 'buy', '500');  // only 200 USDC of asks
    expect(q.complete).toBe(false);
    expect(q.spend).toBe('200');   // what would actually fill
    expect(q.receive).toBe('100');
  });

  it('rounds the user’s proceeds down, never up', () => {
    // 1 wei of USDC at a price of 3 buys a third of a wei of LAX: the book
    // pays 0, and rounding up would promise a unit nobody delivers.
    const dust = book([['1', '1']], [['3', '1']]);
    expect(() => quoteFromBook(dust, 'buy', '0.000000000000000001')).toThrow(IgniteUnavailable);

    const odd = book([['1', '1']], [['3', '10']]);
    const q = quoteFromBook(odd, 'buy', '10');
    expect(q.receive).toBe('3.333333333333333333');   // not …34
  });

  it('refuses an empty side rather than quoting zero', () => {
    expect(() => quoteFromBook(book([['1', '5']], []), 'buy', '1')).toThrow(IgniteUnavailable);
    expect(() => quoteFromBook(book([], [['1', '5']]), 'sell', '1')).toThrow(IgniteUnavailable);
  });

  it('refuses an amount that is zero, negative or not a decimal', () => {
    expect(() => quoteFromBook(SIMPLE, 'buy', '0')).toThrow(SwapResponseInvalid);
    expect(() => quoteFromBook(SIMPLE, 'buy', '-5')).toThrow(SwapResponseInvalid);
    expect(() => quoteFromBook(SIMPLE, 'buy', '1e18')).toThrow(/Invalid amount/);
  });

  it('keeps precision a Number would lose', () => {
    // 0.1 + 0.2 territory: these sizes are exact here and would not be as doubles.
    const fine = book([['1', '1']], [['0.1', '0.3'], ['0.2', '0.3']]);
    const q = quoteFromBook(fine, 'buy', '0.09');
    // 0.03 clears the first level (0.1 × 0.3) for 0.3 base, 0.06 clears the
    // second (0.2 × 0.3) for another 0.3.
    expect(q.spend).toBe('0.09');
    expect(q.receive).toBe('0.6');
    expect(q.price).toBe('0.15');             // 0.09 / 0.6, exact
    expect(q.complete).toBe(true);
  });
});

describe('reading Ignite’s answers', () => {
  const PAIR = {
    ticker_id: 'AGII_LAX', base_currency: 'AGII', target_currency: 'LAX',
    pool_id: 'ignite:agii_lax', type: 'spot', status: 'active',
    trade_url: 'https://ignite.trade/trade/AGII_LAX',
  };

  it('reads pairs and tickers, and asks the documented host', async () => {
    const { urls, fetchImpl } = fakeFetch([{ body: [PAIR] }]);
    const pairs = await fetchIgnitePairs({ fetchImpl });
    expect(pairs[0]).toMatchObject({ tickerId: 'AGII_LAX', base: 'AGII', target: 'LAX' });
    expect(urls[0]).toBe(`${IGNITE_API_BASE}/v1/market-data/pairs`);

    const ticker = {
      ticker_id: 'LAX_USDC', base_currency: 'LAX', target_currency: 'USDC', pool_id: 'ignite:lax_usdc',
      last_price: '1.004', base_volume: '10', target_volume: '10.04',
      bid: '1.0', ask: null, high: '1.1', low: '0.9',
    };
    const t = await fetchIgniteTickers({ fetchImpl: fakeFetch([{ body: [ticker] }]).fetchImpl });
    // An empty side is null, and stays null — not 0, which would read as a
    // real bid of nothing.
    expect(t[0].ask).toBeNull();
    expect(t[0].bid).toBe('1.0');
  });

  it('refuses a level that is not a pair of decimal strings', async () => {
    const bad = { ticker_id: 'LAX_USDC', timestamp: '1700050000123', bids: [], asks: [[2, '1']] };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl: fakeFetch([{ body: bad }]).fetchImpl }))
      .rejects.toThrow(SwapResponseInvalid);
  });

  it('refuses a book that is not sorted best first', async () => {
    const unsorted = { ticker_id: 'LAX_USDC', timestamp: '1700050000123', bids: [], asks: [['3', '1'], ['2', '1']] };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl: fakeFetch([{ body: unsorted }]).fetchImpl }))
      .rejects.toThrow(/sorted best first/);
  });

  it('refuses a crossed book', async () => {
    const crossed = { ticker_id: 'LAX_USDC', timestamp: '1700050000123', bids: [['3', '1']], asks: [['2', '1']] };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl: fakeFetch([{ body: crossed }]).fetchImpl }))
      .rejects.toThrow(/crossed/);
  });

  it('refuses a book for a different market', async () => {
    const other = { ticker_id: 'JOT_LAX', timestamp: '1700050000123', bids: [], asks: [['2', '1']] };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl: fakeFetch([{ body: other }]).fetchImpl }))
      .rejects.toThrow(/answered for JOT_LAX/);
  });

  it('refuses an error envelope delivered with a 200', async () => {
    const body = { error: 'Account on hold', code: 'CUSTODY_HOLD' };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl: fakeFetch([{ body }]).fetchImpl }))
      .rejects.toThrow(/Account on hold/);
  });

  it('turns the statuses that matter into codes the screen can branch on', async () => {
    const cases: Array<[number, string, Record<string, string> | undefined]> = [
      [451, 'RESTRICTED_JURISDICTION', undefined],
      [429, 'RATE_LIMITED', { 'retry-after': '30' }],
      [404, 'NOT_FOUND', undefined],
      [500, 'SERVER_ERROR', undefined],
    ];
    for (const [status, code, headers] of cases) {
      const { fetchImpl } = fakeFetch([{ status, body: {}, headers }]);
      await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl }))
        .rejects.toMatchObject({ name: 'IgniteUnavailable', code });
    }
    // Retry-After is carried through so a caller can wait the stated time.
    const { fetchImpl } = fakeFetch([{ status: 429, body: {}, headers: { 'retry-after': '30' } }]);
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl }))
      .rejects.toMatchObject({ retryAfterSeconds: 30 });
  });

  it('reports a dead network as unavailable, not as a bad response', async () => {
    const fetchImpl: IgniteFetch = async () => { throw new Error('ECONNREFUSED'); };
    await expect(fetchIgniteOrderbook('LAX_USDC', { fetchImpl }))
      .rejects.toMatchObject({ name: 'IgniteUnavailable', code: 'NETWORK' });
  });

  it('builds the documented request and prices it in one call', async () => {
    const body = { ticker_id: 'LAX_USDC', timestamp: '1700050000123', bids: [['1.9', '100']], asks: [['2', '100']] };
    const { urls, fetchImpl } = fakeFetch([{ body }]);
    const q = await quoteIgniteSwap('LAX_USDC', 'buy', '50', { fetchImpl, depth: 20 });
    expect(urls[0]).toBe(`${IGNITE_API_BASE}/v1/market-data/orderbook?ticker_id=LAX_USDC&depth=20`);
    expect(q.receive).toBe('25');
  });

  it('refuses a ticker id that is not one', async () => {
    const { fetchImpl } = fakeFetch([{ body: {} }]);
    await expect(fetchIgniteOrderbook('LAX/USDC', { fetchImpl })).rejects.toThrow(/Not a ticker id/);
  });

  it('builds ticker ids the way Ignite publishes them', () => {
    expect(igniteTickerId('lax', 'usdc')).toBe('LAX_USDC');
  });
});
