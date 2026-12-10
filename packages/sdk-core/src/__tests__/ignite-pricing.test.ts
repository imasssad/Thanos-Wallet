import { describe, it, expect } from 'vitest';
import {
  IGNITE_USD_ANCHORS,
  fetchIgniteUsdPrices,
  igniteUsdMap,
  igniteUsdPrices,
} from '../swaps/ignite-pricing';
import type { IgniteFetch, IgniteTicker } from '../swaps/ignite-market-data';

/**
 * Ignite is the wallet's only price source for the assets it trades, so
 * these numbers end up under every balance on every screen. The old
 * behaviour — LITHO typed in at 8.82, JOT at 0.50 on the backend — is
 * exactly what a test cannot let back in, and a bad bridge through LAX
 * would misprice ten tokens at once rather than one.
 *
 * Shapes follow docs/integrations/IGNITE-market-data-openapi.json, with
 * the real figures the venue served on 2026-12-10.
 */

const ticker = (
  tickerId: string, base: string, target: string, lastPrice: string,
  extra: Partial<IgniteTicker> = {},
): IgniteTicker => ({
  tickerId, base, target, lastPrice,
  baseVolume: '1', targetVolume: '1',
  bid: null, ask: null, high: lastPrice, low: lastPrice,
  ...extra,
} as IgniteTicker);

/** USDT buys 0.9999 LAX, so one LAX is a hair over a dollar. */
const USDT_LAX = ticker('USDT_LAX', 'USDT', 'LAX', '0.999900009999', { targetVolume: '1.504' });
const LITHO_USDT = ticker('LITHO_USDT', 'LITHO', 'USDT', '6.79728', { targetVolume: '1142.1' });
const LITHO_USDC = ticker('LITHO_USDC', 'LITHO', 'USDC', '6.80272', { targetVolume: '4.29' });
const JOT_LAX = ticker('JOT_LAX', 'JOT', 'LAX', '0.0994371855267', { targetVolume: '72730.5' });
const XRP_LAX = ticker('XRP_LAX', 'XRP', 'LAX', '0.819590040996', { targetVolume: '8.26' });

describe('pricing the ecosystem from Ignite’s tickers', () => {
  it('anchors USDT and USDC at a dollar, by the venue’s own accounting', () => {
    const prices = igniteUsdPrices([USDT_LAX]);
    expect(prices.USDT.usd).toBe(1);
    expect(prices.USDC.usd).toBe(1);
    expect(prices.USDT.via).toBe('anchor');
    expect(prices.USDT.market).toBeNull();
    expect(IGNITE_USD_ANCHORS.USDT).toBe(1);
  });

  it('never lets a market re-price an anchor', () => {
    // USDT_LAX would otherwise price USDT off LAX, which is priced off
    // USDT — a circle that ends wherever the loop happened to stop.
    const prices = igniteUsdPrices([USDT_LAX, ticker('USDT_USDC', 'USDT', 'USDC', '0.5')]);
    expect(prices.USDT.usd).toBe(1);
    expect(prices.USDT.via).toBe('anchor');
  });

  it('prices LAX by inverting the USDT market, not by its old peg', () => {
    const prices = igniteUsdPrices([USDT_LAX]);
    expect(prices.LAX.usd).toBeCloseTo(1.0001, 6);
    expect(prices.LAX.market).toBe('USDT_LAX');
    expect(prices.LAX.via).toBe('direct');
  });

  it('prices a dollar-quoted market straight off the book', () => {
    const prices = igniteUsdPrices([LITHO_USDT]);
    expect(prices.LITHO.usd).toBe(6.79728);
    expect(prices.LITHO.via).toBe('direct');
    // And nowhere near the 8.82 that used to be typed into the source.
    expect(prices.LITHO.usd).toBeLessThan(7);
  });

  it('bridges a LAX-quoted market through LAX', () => {
    const prices = igniteUsdPrices([USDT_LAX, JOT_LAX]);
    expect(prices.JOT.usd).toBeCloseTo(0.0994371855267 * (1 / 0.999900009999), 12);
    expect(prices.JOT.via).toBe('bridged');
    expect(prices.JOT.market).toBe('JOT_LAX');
    // The backend's placeholder had JOT at 0.50 — five times the market.
    expect(prices.JOT.usd).toBeLessThan(0.11);
  });

  it('prices nothing in LAX when LAX itself has no market', () => {
    const prices = igniteUsdPrices([JOT_LAX, XRP_LAX]);
    expect(prices.JOT).toBeUndefined();
    expect(prices.XRP).toBeUndefined();
    // The anchors are still a dollar — they need no market.
    expect(prices.USDT.usd).toBe(1);
  });

  it('takes the deeper market when two price the same symbol', () => {
    const prices = igniteUsdPrices([LITHO_USDC, LITHO_USDT]);
    expect(prices.LITHO.market).toBe('LITHO_USDT');   // 1142 USD traded vs 4.29
    expect(prices.LITHO.usd).toBe(6.79728);
    expect(prices.LITHO.volumeUsd).toBeCloseTo(1142.1, 6);
  });

  it('prefers a dollar market over a LAX bridge when depth cannot separate them', () => {
    // Neither market reports a volume, so depth decides nothing and the
    // market quoted in actual dollars is the one to believe.
    const direct = ticker('HEX_USDT', 'HEX', 'USDT', '2', { targetVolume: '0' });
    const bridged = ticker('HEX_LAX', 'HEX', 'LAX', '3', { targetVolume: '0' });
    const prices = igniteUsdPrices([USDT_LAX, bridged, direct]);
    expect(prices.HEX.market).toBe('HEX_USDT');
    expect(prices.HEX.usd).toBe(2);
  });

  it('does not depend on the order the API served the tickers', () => {
    const forwards = igniteUsdPrices([USDT_LAX, LITHO_USDT, LITHO_USDC, JOT_LAX]);
    const backwards = igniteUsdPrices([JOT_LAX, LITHO_USDC, LITHO_USDT, USDT_LAX]);
    expect(igniteUsdMap(backwards)).toEqual(igniteUsdMap(forwards));
  });

  it('refuses a last price of zero, rather than calling it a price', () => {
    const prices = igniteUsdPrices([USDT_LAX, ticker('DEAD_LAX', 'DEAD', 'LAX', '0')]);
    expect(prices.DEAD).toBeUndefined();
  });

  it('refuses a last price that is not a number', () => {
    const prices = igniteUsdPrices([USDT_LAX, ticker('ODD_LAX', 'ODD', 'LAX', 'not-a-number')]);
    expect(prices.ODD).toBeUndefined();
  });

  it('keeps a price whose market volume cannot be read', () => {
    const noVolume = ticker('TUA_LAX', 'TUA', 'LAX', '0.00005', { targetVolume: '0' });
    const prices = igniteUsdPrices([USDT_LAX, noVolume]);
    expect(prices.TUA.usd).toBeGreaterThan(0);
    expect(prices.TUA.volumeUsd).toBeNull();
  });

  it('prices the quote side when the dollar asset is the base', () => {
    // LAX itself is the case that matters, but the rule is general.
    const prices = igniteUsdPrices([ticker('USDC_FOO', 'USDC', 'FOO', '4')]);
    expect(prices.FOO.usd).toBe(0.25);
  });

  it('answers with nothing at all for an empty ticker list', () => {
    const prices = igniteUsdPrices([]);
    expect(Object.keys(prices).sort()).toEqual(['USDC', 'USDT']);
  });

  it('fetches from the base it is given', async () => {
    const urls: string[] = [];
    const fetchImpl: IgniteFetch = async (url) => {
      urls.push(url);
      return {
        ok: true, status: 200,
        headers: { get: () => null },
        json: async () => [
          {
            ticker_id: 'LITHO_USDT', base_currency: 'LITHO', target_currency: 'USDT',
            last_price: '6.79728', base_volume: '168', target_volume: '1142.1',
            bid: '6.79728', ask: '6.80272', high: '6.80272', low: '6.59736',
          },
        ],
      };
    };

    const prices = await fetchIgniteUsdPrices({ apiBase: '/ignite', fetchImpl });
    expect(urls[0]).toBe('/ignite/v1/market-data/tickers');
    expect(prices.LITHO.usd).toBe(6.79728);
  });
});
