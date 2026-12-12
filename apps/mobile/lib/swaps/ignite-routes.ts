// Copied from packages/sdk-core/src/swaps/ignite-routes.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Turning Ignite's market list into the two directions a user can trade, and
 * saying in plain words why a price did not arrive.
 *
 * None of this touches the network or React, so every client shares it: the
 * wording of "Ignite is not available in this location" should not differ
 * between the web app, the desktop build, the extension and the phone.
 */
import { IgniteUnavailable, igniteTickerId, type IgnitePair, type IgniteSide } from './ignite-market-data';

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
 * way the user happened to arrange the two pickers.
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

/** The route for a from/to the user picked, or null if Ignite has no market. */
export function findRoute(routes: readonly IgniteRoute[], from: string, to: string): IgniteRoute | null {
  const f = from.trim().toUpperCase();
  const t = to.trim().toUpperCase();
  return routes.find(r => r.from.toUpperCase() === f && r.to.toUpperCase() === t) ?? null;
}

/** Every asset that can be the "from" side of some market Ignite lists. */
export function routeSymbols(routes: readonly IgniteRoute[]): string[] {
  return [...new Set(routes.map(r => r.from))].sort((a, b) => a.localeCompare(b));
}

/**
 * Everything a given `from` can be traded into.
 *
 * Offering a `to` with no market would only produce an error the user cannot
 * fix by changing anything on the screen.
 */
export function routeTargets(routes: readonly IgniteRoute[], from: string): string[] {
  const f = from.trim().toUpperCase();
  const list = routes.filter(r => r.from.toUpperCase() === f).map(r => r.to);
  return [...new Set(list)].sort((a, b) => a.localeCompare(b));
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
      case 'RESTARTING':
        return e.retryAfterSeconds
          ? `Ignite is restarting — try again in ${e.retryAfterSeconds}s.`
          : 'Ignite is restarting — try again shortly.';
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
 * The exact value stays available for a tooltip; this is only what fits on
 * the row.
 */
export function forDisplay(value: string, places = 8): string {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length <= places) return value;
  const cut = fraction.slice(0, places).replace(/0+$/, '');
  return cut ? `${whole}.${cut}…` : `${whole}…`;
}
