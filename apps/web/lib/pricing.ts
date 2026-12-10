/**
 * Pricing for the web app.
 *
 * The price source lives in @thanos/sdk-core (tokens/pricing.ts), shared by
 * every client: Ignite's live book for everything Ignite trades, CoinGecko
 * for the rest. This module is the thin web glue — it merges the web token
 * table's default `priceUsd` in for any symbol neither source covers.
 *
 * The one web-specific part is where Ignite is read from. Its market-data
 * endpoints send no `access-control-allow-origin`, so a page cannot call
 * them directly; next.config.js proxies them under `/ignite`, and the call
 * below points the shared fetch at that path. Importing this module is what
 * configures it, and `usePrices`/`useQuotes` both come through here.
 */
import { TOKENS, type Token } from './tokens';
import {
  configureIgnitePrices, fetchEcosystemPrices, HARD_PRICES, PLACEHOLDER_PRICES,
} from '@thanos/sdk-core';

configureIgnitePrices('/ignite');

export { HARD_PRICES, PLACEHOLDER_PRICES };

/** Latest USD prices — ONLY for symbols with a real source: Ignite's book
 *  for the assets it lists, plus whatever CoinGecko priced live for the
 *  rest. Symbols with no feed are intentionally ABSENT (not back-filled
 *  from TOKENS[].priceUsd), so the UI renders "—" instead of a fabricated
 *  number (client directive 2026-06-15: "be careful and accurate … price
 *  unknown → show —"). Cached 60s (in sdk-core). */
export async function fetchAllPrices(): Promise<Record<string, number>> {
  return fetchEcosystemPrices();
}

/** Tokens with their priceUsd fields updated from the latest fetch. */
export async function getTokensWithLivePrices(): Promise<Token[]> {
  const prices = await fetchAllPrices();
  return TOKENS.map((t) => ({ ...t, priceUsd: prices[t.sym] ?? t.priceUsd }));
}
