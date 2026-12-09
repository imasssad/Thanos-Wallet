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
 *
 * Routes, error wording and display trimming live in sdk-core, shared with
 * the desktop build, the extension and the phone; only the React plumbing
 * and this app's API base are here.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  describeIgniteError,
  fetchIgnitePairs,
  quoteIgniteSwap,
  routeSymbols,
  routesFor,
  type BookQuote,
  type IgnitePair,
  type IgniteRoute,
} from '@thanos/sdk-core';

export { describeIgniteError, findRoute, forDisplay, routeTargets, type IgniteRoute } from '@thanos/sdk-core';

/** Same-origin prefix; the rewrite appends the real path unchanged. */
const IGNITE_BASE = '/ignite';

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
  const symbols = useMemo(() => routeSymbols(routes), [routes]);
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
