// Copied from packages/sdk-core/src/swaps/provider-flags.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Which swap providers the wallet may use, decided by our server.
 *
 * Ignite is **off by default** and stays off unless the server says
 * otherwise. That default is the point: the published Ignite API has no
 * quote, swap or status endpoint (see docs/IGNITE-API-REVIEW.md), so the
 * provider cannot work until it is rebuilt against the real contract. A
 * build-time constant would need a release of four clients to change;
 * a server flag can be turned on the day the integration is ready, and off
 * again the hour it misbehaves.
 *
 * MultX is unaffected and defaults ON: nothing here is a reason to change
 * the bridge.
 */

export interface SwapProviderFlags {
  multx:  boolean;
  ignite: boolean;
}

/** What the wallet uses when the server has not answered (yet, or at all).
 *  Unreachable server must never silently enable a provider. */
export const DEFAULT_SWAP_PROVIDER_FLAGS: Readonly<SwapProviderFlags> = Object.freeze({
  multx:  true,
  ignite: false,
});

/**
 * Read the server's answer strictly. A field that is not a boolean is not
 * an instruction, so it falls back to the default rather than being coerced
 * — `"false"`, `0` and `null` must never read as "enabled".
 */
export function parseSwapProviderFlags(body: unknown): SwapProviderFlags {
  if (typeof body !== 'object' || body === null) return { ...DEFAULT_SWAP_PROVIDER_FLAGS };
  const o = body as Record<string, unknown>;
  const providers = (typeof o.providers === 'object' && o.providers !== null)
    ? o.providers as Record<string, unknown>
    : o;
  return {
    multx:  typeof providers.multx  === 'boolean' ? providers.multx  : DEFAULT_SWAP_PROVIDER_FLAGS.multx,
    ignite: typeof providers.ignite === 'boolean' ? providers.ignite : DEFAULT_SWAP_PROVIDER_FLAGS.ignite,
  };
}

export interface SwapProviderFlagSourceConfig {
  /** Our own API, e.g. https://thanos.fi/api. */
  apiBase:    string;
  fetchImpl?: typeof fetch;
  /** How long an answer is trusted before it is read again. Default 5 min. */
  ttlMs?:     number;
  timeoutMs?: number;
}

export interface SwapProviderFlagSource {
  /** The flags as last known. Never throws, never blocks; the safe default
   *  until the first successful read. */
  current(): SwapProviderFlags;
  /** Read the server again. Never throws — a failed read keeps the last
   *  known answer, and the default if there has never been one. */
  refresh(): Promise<SwapProviderFlags>;
  /** Refresh only when the cached answer is older than the TTL. */
  ensureFresh(): Promise<SwapProviderFlags>;
}

export const SWAP_PROVIDERS_PATH = '/swap-providers';

export function createSwapProviderFlagSource(config: SwapProviderFlagSourceConfig): SwapProviderFlagSource {
  const base = config.apiBase.replace(/\/$/, '');
  const ttl = config.ttlMs ?? 5 * 60_000;
  const timeoutMs = config.timeoutMs ?? 4_000;
  const doFetch = config.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  let flags: SwapProviderFlags = { ...DEFAULT_SWAP_PROVIDER_FLAGS };
  let readAt = 0;
  let inFlight: Promise<SwapProviderFlags> | null = null;

  const refresh = async (): Promise<SwapProviderFlags> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await doFetch(`${base}${SWAP_PROVIDERS_PATH}`, {
          headers: { accept: 'application/json' },
          signal:  ctrl.signal,
        });
        if (!res.ok) return flags;           // keep what we had; never opens a provider
        flags = parseSwapProviderFlags(await res.json());
        readAt = Date.now();
        return flags;
      } catch {
        return flags;
      } finally {
        clearTimeout(timer);
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    current: () => ({ ...flags }),
    refresh,
    ensureFresh: async () => (Date.now() - readAt < ttl ? { ...flags } : refresh()),
  };
}
