/**
 * Which swap providers this build may use, as decided by our API.
 *
 * Thin wrapper over the shared source in sdk-core so every screen reads the
 * same cached answer instead of each fetching its own. Ignite defaults off;
 * see docs/IGNITE-API-REVIEW.md for why.
 */
import { createSwapProviderFlagSource, DEFAULT_SWAP_PROVIDER_FLAGS, type SwapProviderFlags } from '@thanos/sdk-core';

const API_BASE =
  (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_API_BASE_URL) || '/api';

const source = createSwapProviderFlagSource({ apiBase: API_BASE });

export function swapProviders(): SwapProviderFlags {
  return source.current();
}

export async function refreshSwapProviders(): Promise<SwapProviderFlags> {
  return source.ensureFresh();
}

export { DEFAULT_SWAP_PROVIDER_FLAGS };
export type { SwapProviderFlags };
