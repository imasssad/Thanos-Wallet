/**
 * Symbol → CoinGecko ID + price-policy map.
 *
 * Mirrors the clients' own map (packages/sdk-core/src/tokens/pricing.ts) so
 * everyone sees the same prices:
 *   Ignite          — authoritative for every symbol it trades, live from
 *                     its book (lib/ignite-prices.ts)
 *   Everything else — fetched live from CoinGecko's `/simple/price`
 *
 * Nothing is hard-coded any more. LITHO sat here at 8.82, LAX at its
 * 1.0001 peg and JOT at a 0.50 placeholder; Ignite trades all three, and
 * its book had LITHO near 6.80 and JOT near 0.099 — so those constants
 * were not conservative, they were wrong.
 */

/** Retired: Ignite prices these. Kept empty so the job's merge order and
 *  DEFAULT_REFRESH_SYMBOLS keep their shape.
 *  @deprecated nothing belongs in here. */
export const HARD_PRICES: Record<string, number> = {};

/** Retired alongside HARD_PRICES.
 *  @deprecated nothing belongs in here either. */
export const PLACEHOLDER_PRICES: Record<string, number> = {};

/**
 * Symbols Ignite is known to trade, observed on its live tickers
 * (2026-12-10). This never supplies a price — it only stops CoinGecko
 * supplying one when Ignite is unreachable, so a symbol the wallet prices
 * from Ignite is absent from the cache rather than carrying another
 * market's number. Widened at runtime by whatever the last successful
 * ticker fetch listed.
 */
export const IGNITE_PRICED_SYMBOLS: string[] = [
  'LAX', 'LITHO', 'JOT', 'FGPT', 'MUSA', 'IMAGE', 'TUA', 'COLLE', 'HEX', 'ONE', 'XRP',
  'USDT', 'USDC',
];

/** Symbol → CoinGecko coin id. Lower-cased everywhere downstream. */
export const COINGECKO_IDS: Record<string, string> = {
  LitBTC: 'bitcoin',
  // No FGPT mapping — the CoinGecko id 'furgpt' no longer exists.
  IMAGE:  'imagen-ai',
  COLLE:  'colle-ai',
  SOL:    'solana',
  BTC:    'bitcoin',
  ATOM:   'cosmos',
  ETH:    'ethereum',
  BNB:    'binancecoin',
  POL:    'matic-network',
  MATIC:  'matic-network',
  AVAX:   'avalanche-2',
};

/** Default symbol set for the scheduled price refresh — everything the
 *  wallet UI ever needs at runtime. Extra symbols can be passed in the
 *  job payload to override. */
export const DEFAULT_REFRESH_SYMBOLS: string[] = Array.from(new Set([
  ...IGNITE_PRICED_SYMBOLS,
  ...Object.keys(COINGECKO_IDS),
]));
