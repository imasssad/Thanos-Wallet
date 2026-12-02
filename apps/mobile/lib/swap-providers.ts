/**
 * Which swap providers this build may use, as decided by our API.
 * Ignite defaults off; see docs/IGNITE-API-REVIEW.md.
 */
import { createSwapProviderFlagSource, type SwapProviderFlags } from './swaps/provider-flags';

const API_BASE = String(
  (typeof process !== 'undefined' ? process.env?.EXPO_PUBLIC_API_BASE_URL : undefined) ||
    'https://thanos.fi/api',
).replace(/\/$/, '');

const source = createSwapProviderFlagSource({ apiBase: API_BASE });

export function swapProviders(): SwapProviderFlags { return source.current(); }
export async function refreshSwapProviders(): Promise<SwapProviderFlags> { return source.ensureFresh(); }
export type { SwapProviderFlags };
