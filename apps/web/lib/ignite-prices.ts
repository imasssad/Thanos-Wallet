'use client';
/**
 * Live Ignite prices for the Swap screen.
 *
 * The browser reaches Ignite through the same-origin `/ignite` rewrite
 * (next.config.js): their API sends no access-control-allow-origin for our
 * host, so a direct fetch is blocked. Only the public market-data routes are
 * proxied — the trading API must be called from the user's own connection,
 * because its jurisdiction check reads the caller's IP.
 *
 * Ignite has no quote endpoint, so a price is walked out of the order book by
 * sdk-core's `quoteFromBook`. Everything stays a decimal string: an exact
 * amount is the point of the exercise.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  IgniteUnavailable,
  fetchIgnitePairs,
  igniteTickerId,
  quoteIgniteSwap,
  type BookQuote,
  type IgnitePair,
  type IgniteSide,
} from '@thanos/sdk-core';

/** Same-origin prefix; the rewrite appends the real path unchanged. */
const IGNITE_BASE = '/ignite';

/** One direction a user can trade, derived from a published pair. */
export interface IgniteRoute {
  readonly tickerId: string;
  readonly from: string;
  readonly to: string;
  readonly side: IgniteSide;
}

/**
 * Both directions of every pair Ignite lists.
 *
 * A pair BASE_QUOTE can be traded either way: selling BASE for QUOTE is a
 * sell, spending QUOTE on BASE is a buy. The side decides which half of the
 * book is walked, so it has to come from the pair rather than from whichever
 * way the user happened to arrange the two dropdowns.
 */
export function routesFor(pairs: readonly IgnitePair[]): IgniteRoute[] {
  const out: IgniteRoute[] = [];
  for (const p of pairs) {
    const tickerId = p.tickerId || igniteTickerId(p.base, p.target);
    out.push({ tickerId, from: p.base, to: p.target, side: 'sell' });
    out.push({ tickerId, from: p.target, to: p.base, side: 'buy' });
  }
  return out;
}

export function findRoute(routes: readonly IgniteRoute[], from: string, to: string): IgniteRoute | null {
  const f = from.trim().toUpperCase();
  const t = to.trim().toUpperCase();
  return routes.find(r => r.from.toUpperCase() === f && r.to.toUpperCase() === t) ?? null;
}

export interface PairsState {
  readonly loading: boolean;
  readonly pairs: readonly IgnitePair[];
  readonly routes: readonly IgniteRoute[];
  readonly symbols: readonly string[];
  readonly error: string | null;
}

/** Ignite's live pair list. Fetched once per mount; it changes rarely. */
export function useIgnitePairs(enabled: boolean): PairsState {
  const [pairs, setPairs] = useState<readonly IgnitePair[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);

  useEffect(() => {
    if (!enabled) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void fetchIgnitePairs({ apiBase: IGNITE_BASE })
      .then(p => { if (!cancelled) { setPairs(p); setError(null); } })
      .catch((e: unknown) => { if (!cancelled) setError(describeIgniteError(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [enabled]);

  const routes = useMemo(() => routesFor(pairs), [pairs]);
  const symbols = useMemo(
    () => [...new Set(routes.map(r => r.from))].sort((a, b) => a.localeCompare(b)),
    [routes],
  );
  return { loading, pairs, routes, symbols, error };
}

export interface QuoteState {
  readonly loading: boolean;
  readonly quote: BookQuote | null;
  /** A sentence to show the user. Null when there is nothing wrong. */
  readonly error: string | null;
}

/**
 * Price `amount` of `route.from` against the live book, debounced while the
 * user types.
 *
 * Every answer carries the request it belongs to: a slow reply for an amount
 * the user has already changed must never overwrite a newer one, or the
 * screen shows a price for a trade nobody asked for.
 */
export function useIgniteQuote(route: IgniteRoute | null, amount: string, enabled: boolean): QuoteState {
  const [state, setState] = useState<QuoteState>({ loading: false, quote: null, error: null });
  const latest = useRef(0);

  useEffect(() => {
    const trimmed = amount.trim();
    if (!enabled || !route || trimmed === '' || Number(trimmed) <= 0) {
      setState({ loading: false, quote: null, error: null });
      return;
    }
    const id = ++latest.current;
    setState(s => ({ ...s, loading: true }));
    const timer = setTimeout(() => {
      void quoteIgniteSwap(route.tickerId, route.side, trimmed, { apiBase: IGNITE_BASE })
        .then(q => { if (id === latest.current) setState({ loading: false, quote: q, error: null }); })
        .catch((e: unknown) => {
          if (id === latest.current) setState({ loading: false, quote: null, error: describeIgniteError(e, route) });
        });
    }, 400);
    return () => clearTimeout(timer);
  }, [route, amount, enabled]);

  return state;
}

/**
 * A failure in words a user can act on.
 *
 * A restricted jurisdiction is an answer, not a fault, and saying so is far
 * better than a spinner that never resolves.
 */
export function describeIgniteError(e: unknown, route?: IgniteRoute | null): string {
  if (e instanceof IgniteUnavailable) {
    switch (e.code) {
      case 'RESTRICTED_JURISDICTION':
        return 'Ignite is not available in this location.';
      case 'RATE_LIMITED':
        return e.retryAfterSeconds
          ? `Ignite is busy — try again in ${e.retryAfterSeconds}s.`
          : 'Ignite is busy — try again shortly.';
      case 'NOT_FOUND':
        return route
          ? `Ignite has no ${route.side === 'buy' ? 'sellers' : 'buyers'} for ${route.from} → ${route.to} right now.`
          : 'Ignite does not list this market.';
      case 'TIMEOUT':
        return 'Ignite did not answer in time.';
      default:
        return 'Could not reach Ignite for a price.';
    }
  }
  // A shape we refused to read. Saying "no price" is honest; showing a
  // half-parsed number would not be.
  return e instanceof Error && e.name === 'SwapResponseInvalid'
    ? 'Ignite sent a price we could not read.'
    : 'Could not get a price from Ignite.';
}

/**
 * Trim an exact decimal string for display without rounding it up.
 *
 * The exact value stays available for the title attribute; this is only what
 * fits on the row.
 */
export function forDisplay(value: string, places = 8): string {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length <= places) return value;
  const cut = fraction.slice(0, places).replace(/0+$/, '');
  return cut ? `${whole}.${cut}…` : `${whole}…`;
}
