/**
 * Routes and wording shared by every client's Swap screen.
 *
 * The direction matters more than it looks: a pair is published one way
 * round, and reading the wrong half of the book would quote a user a price
 * that is the reciprocal of the real one.
 */
import { describe, expect, it } from 'vitest';
import { IgniteUnavailable, type IgnitePair } from '../swaps/ignite-market-data';
import {
  describeIgniteError, findRoute, forDisplay, routeSymbols, routeTargets, routesFor,
} from '../swaps/ignite-routes';

const PAIRS: IgnitePair[] = [
  { tickerId: 'LAX_USDC', base: 'LAX', target: 'USDC', poolId: 'ignite:lax_usdc', tradeUrl: 'https://ignite.trade/trade/LAX_USDC' },
  { tickerId: 'LITHO_USDC', base: 'LITHO', target: 'USDC', poolId: 'ignite:litho_usdc', tradeUrl: 'https://ignite.trade/trade/LITHO_USDC' },
];

describe('routesFor', () => {
  it('gives both directions of every pair, with the side the book needs', () => {
    const routes = routesFor(PAIRS);
    expect(routes).toHaveLength(4);
    expect(routes).toContainEqual({ tickerId: 'LAX_USDC', from: 'LAX', to: 'USDC', side: 'sell' });
    expect(routes).toContainEqual({ tickerId: 'LAX_USDC', from: 'USDC', to: 'LAX', side: 'buy' });
  });

  it('builds the ticker id when a pair omits it', () => {
    const routes = routesFor([{ tickerId: '', base: 'lax', target: 'usdc', poolId: 'p', tradeUrl: 'u' }]);
    expect(routes[0].tickerId).toBe('LAX_USDC');
  });
});

describe('findRoute', () => {
  const routes = routesFor(PAIRS);

  it('matches regardless of case and surrounding space', () => {
    expect(findRoute(routes, ' usdc ', 'lax')).toEqual({
      tickerId: 'LAX_USDC', from: 'USDC', to: 'LAX', side: 'buy',
    });
  });

  it('is null for a market Ignite does not list', () => {
    expect(findRoute(routes, 'LAX', 'LITHO')).toBeNull();
  });
});

describe('route options', () => {
  it('lists every tradable "from", sorted and deduplicated', () => {
    expect(routeSymbols(routesFor(PAIRS))).toEqual(['LAX', 'LITHO', 'USDC']);
  });

  it('lists only what a given "from" has a market against', () => {
    const routes = routesFor(PAIRS);
    expect(routeTargets(routes, 'USDC')).toEqual(['LAX', 'LITHO']);
    expect(routeTargets(routes, 'lax')).toEqual(['USDC']);
    expect(routeTargets(routes, 'BTC')).toEqual([]);
  });
});

describe('describeIgniteError', () => {
  it('says a restricted jurisdiction is an answer, not a fault', () => {
    const msg = describeIgniteError(new IgniteUnavailable('nope', 'RESTRICTED_JURISDICTION'));
    expect(msg).toBe('Ignite is not available in this location.');
  });

  it('passes on how long to wait when Ignite says so', () => {
    expect(describeIgniteError(new IgniteUnavailable('busy', 'RATE_LIMITED', 30)))
      .toBe('Ignite is busy — try again in 30s.');
    expect(describeIgniteError(new IgniteUnavailable('busy', 'RATE_LIMITED')))
      .toBe('Ignite is busy — try again shortly.');
  });

  it('names the missing side of the book in the user\'s own direction', () => {
    const [sellRoute] = routesFor(PAIRS);
    expect(describeIgniteError(new IgniteUnavailable('gone', 'NOT_FOUND'), sellRoute))
      .toBe('Ignite has no buyers for LAX → USDC right now.');
    const buyRoute = findRoute(routesFor(PAIRS), 'USDC', 'LAX')!;
    expect(describeIgniteError(new IgniteUnavailable('gone', 'NOT_FOUND'), buyRoute))
      .toBe('Ignite has no sellers for USDC → LAX right now.');
  });

  it('admits a shape it refused to read rather than showing half a number', () => {
    const bad = new Error('levels out of order');
    bad.name = 'SwapResponseInvalid';
    expect(describeIgniteError(bad)).toBe('Ignite sent a price we could not read.');
  });

  it('falls back to plain words for anything else', () => {
    expect(describeIgniteError(new Error('socket hang up')))
      .toBe('Could not get a price from Ignite.');
  });
});

describe('forDisplay', () => {
  it('leaves a short value exactly as it is', () => {
    expect(forDisplay('1234.5')).toBe('1234.5');
  });

  it('truncates — never rounds up — and marks that it did', () => {
    expect(forDisplay('0.1999999999999')).toBe('0.19999999…');
    expect(forDisplay('0.123456789', 4)).toBe('0.1234…');
  });

  it('drops a fraction that is all zeros past the cut', () => {
    expect(forDisplay('7.000000000001')).toBe('7…');
  });
});
