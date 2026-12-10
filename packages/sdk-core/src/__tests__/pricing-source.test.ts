import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Who gets to set a price.
 *
 * The rule is one sentence: if Ignite trades it, Ignite prices it, and no
 * other feed may contribute a number for that symbol — not as an override,
 * not as a fallback when the venue is down. CoinGecko exists here only for
 * the assets Ignite does not list.
 *
 * Each test re-imports the module so its 60-second cache starts empty.
 */

const TICKERS = [
  {
    ticker_id: 'USDT_LAX', base_currency: 'USDT', target_currency: 'LAX',
    last_price: '0.999900009999', base_volume: '1.5', target_volume: '1.5',
    bid: '0.9994995', ask: '0.999900009999', high: '0.999900009999', low: '0.999900009999',
  },
  {
    ticker_id: 'LITHO_USDT', base_currency: 'LITHO', target_currency: 'USDT',
    last_price: '6.79728', base_volume: '168', target_volume: '1142.1',
    bid: '6.79728', ask: '6.80272', high: '6.80272', low: '6.59736',
  },
  {
    ticker_id: 'MUSA_LAX', base_currency: 'MUSA', target_currency: 'LAX',
    last_price: '0.000565641944371', base_volume: '285749812', target_volume: '161600',
    bid: '0.000564907491748', ask: '0.000565666849382', high: '0.00056581256093', low: '0.000564783543411',
  },
];

/** What CoinGecko would say if anyone asked it about these symbols —
 *  `/coins/markets` rows, and the flatter `/simple/price` shape. */
const SIMPLE = {
  bitcoin:  { usd: 91234.5 },
  'mansa-ai': { usd: 0.42 },
  tether:   { usd: 0.9994 },
};

const MARKETS = [
  { id: 'bitcoin', current_price: 91234.5, price_change_percentage_24h: 1.234, image: 'https://cg/btc.png' },
  { id: 'mansa-ai', current_price: 0.42, price_change_percentage_24h: -5, image: 'https://cg/musa.png' },
  { id: 'tether', current_price: 0.9994, price_change_percentage_24h: 0.01 },
];

type Answer = { ok: boolean; body: unknown };

function stubFetch(handler: (url: string) => Answer | Promise<Answer>) {
  const calls: string[] = [];
  const impl = vi.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const a = await handler(url);
    return {
      ok: a.ok,
      status: a.ok ? 200 : 503,
      headers: { get: () => null },
      json: async () => a.body,
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', impl);
  return calls;
}

const coingecko = (url: string): Answer =>
  url.includes('/coins/markets') ? { ok: true, body: MARKETS } : { ok: true, body: SIMPLE };

const igniteUp = (url: string): Answer =>
  url.includes('/v1/market-data/tickers') ? { ok: true, body: TICKERS }
    : url.includes('coingecko') ? coingecko(url)
      : { ok: false, body: {} };

const igniteDown = (url: string): Answer =>
  url.includes('/v1/market-data/tickers') ? { ok: false, body: { error: 'nope' } }
    : url.includes('coingecko') ? coingecko(url)
      : { ok: false, body: {} };

async function load() {
  vi.resetModules();
  return import('../tokens/pricing');
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('who sets the price', () => {
  it('prices LITHO from Ignite, not from the 8.82 that used to be in the source', async () => {
    stubFetch(igniteUp);
    const { fetchEcosystemPrices } = await load();
    const prices = await fetchEcosystemPrices();
    expect(prices.LITHO).toBe(6.79728);
  });

  it('prices LAX from the book instead of its old 1.0001 peg constant', async () => {
    stubFetch(igniteUp);
    const { fetchEcosystemPrices, HARD_PRICES } = await load();
    const prices = await fetchEcosystemPrices();
    expect(prices.LAX).toBeCloseTo(1.0001, 6);
    // And the constants are gone, not merely unused.
    expect(HARD_PRICES).toEqual({});
  });

  it('overrides CoinGecko for a symbol both of them price', async () => {
    stubFetch(igniteUp);
    const { fetchEcosystemPrices } = await load();
    const prices = await fetchEcosystemPrices();
    // CoinGecko says MUSA is 0.42; Ignite's book says a thousandth of that.
    expect(prices.MUSA).toBeLessThan(0.001);
    expect(prices.MUSA).not.toBe(0.42);
  });

  it('keeps the dollar anchors at a dollar, not at CoinGecko’s 0.9994', async () => {
    stubFetch(igniteUp);
    const { fetchEcosystemPrices } = await load();
    const prices = await fetchEcosystemPrices();
    expect(prices.USDT).toBe(1);
  });

  it('still uses CoinGecko for assets Ignite does not list', async () => {
    stubFetch(igniteUp);
    const { fetchEcosystemPrices } = await load();
    const prices = await fetchEcosystemPrices();
    expect(prices.BTC).toBe(91234.5);
  });

  it('leaves an Ignite-listed symbol unpriced rather than borrowing a number', async () => {
    stubFetch(igniteDown);
    const { fetchEcosystemPrices } = await load();
    const prices = await fetchEcosystemPrices();
    // MUSA has a CoinGecko listing, but Ignite owns MUSA and Ignite is down.
    expect(prices.MUSA).toBeUndefined();
    expect(prices.LITHO).toBeUndefined();
    expect(prices.LAX).toBeUndefined();
    // Assets that were never Ignite's still price normally.
    expect(prices.BTC).toBe(91234.5);
    // The dollar anchors need no market, so a stablecoin balance survives
    // the outage instead of reading "—".
    expect(prices.USDT).toBe(1);
    expect(prices.USDC).toBe(1);
  });

  it('serves the last price Ignite gave when a later call fails', async () => {
    let up = true;
    stubFetch((url) => (up ? igniteUp(url) : igniteDown(url)));
    const mod = await load();

    expect((await mod.fetchEcosystemPrices()).LITHO).toBe(6.79728);

    // Past the 60s cache, with the venue now refusing.
    up = false;
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 120_000);
    expect((await mod.fetchEcosystemPrices()).LITHO).toBe(6.79728);

    // Past the staleness limit, it goes absent rather than stale.
    vi.setSystemTime(Date.now() + 20 * 60_000);
    expect((await mod.fetchEcosystemPrices()).LITHO).toBeUndefined();
  });

  it('reads Ignite through the base it was configured with', async () => {
    const calls = stubFetch(igniteUp);
    const { configureIgnitePrices, fetchEcosystemPrices, ignitePriceBase } = await load();
    configureIgnitePrices('/ignite');
    await fetchEcosystemPrices();
    expect(ignitePriceBase()).toBe('/ignite');
    expect(calls).toContain('/ignite/v1/market-data/tickers');
  });
});

describe('what a quote may claim', () => {
  it('shows no 24h change for an Ignite-priced symbol, because there is none', async () => {
    stubFetch(igniteUp);
    const { fetchPriceQuotes } = await load();
    const quotes = await fetchPriceQuotes();
    expect(quotes.MUSA.usd).toBeLessThan(0.001);
    // CoinGecko offered -5%, for a different market's price.
    expect(quotes.MUSA.chg24h).toBeNull();
    expect(quotes.MUSA.chg7d).toBeNull();
    expect(quotes.MUSA.marketCap).toBeNull();
  });

  it('carries the venue’s own volume behind an Ignite price', async () => {
    stubFetch(igniteUp);
    const { fetchPriceQuotes } = await load();
    const quotes = await fetchPriceQuotes();
    expect(quotes.LITHO.volume).toBeCloseTo(1142.1, 6);
  });

  it('keeps a CoinGecko logo for an Ignite-priced symbol — artwork is not a price', async () => {
    stubFetch(igniteUp);
    const { fetchPriceQuotes } = await load();
    const quotes = await fetchPriceQuotes();
    expect(quotes.MUSA.image).toBe('https://cg/musa.png');
  });

  it('still gives a full row for an asset Ignite does not list', async () => {
    stubFetch(igniteUp);
    const { fetchPriceQuotes } = await load();
    const quotes = await fetchPriceQuotes();
    expect(quotes.BTC.usd).toBe(91234.5);
    expect(quotes.BTC.chg24h).toBe(1.23);
  });
});
