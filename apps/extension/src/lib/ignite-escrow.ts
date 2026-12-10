/**
 * Ignite's deposit rails, for the Deposit screen.
 *
 * Read straight from Ignite: the escrow config is public and anonymous, and
 * this client reaches the venue from the user's own machine anyway. It is
 * only a list of deposit addresses, minimums and confirmations — nothing
 * about it depends on who is asking.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  depositTargetFor,
  fetchIgniteEscrowConfig,
  railsAccepting,
  type DepositAnswer,
  type EscrowConfig,
  type EscrowRail,
} from '@thanos/sdk-core';
import { describeIgniteFailure } from './ignite-trading';

export {
  IGNITE_WITHDRAWALS_UNSUPPORTED, depositAmountProblems, depositChainNote, depositTargetFor,
  preferredDepositChain,
  type DepositAnswer, type DepositTarget, type EscrowRail,
} from '@thanos/sdk-core';

/** Ignite's own host. Host permissions make it reachable from the popup. */
const IGNITE_BASE = 'https://api.ignite.trade';

export interface EscrowState {
  readonly loading: boolean;
  readonly config: EscrowConfig | null;
  readonly error: string | null;
}

/** Ignite's rails. Fetched once per mount; they change rarely. */
export function useIgniteEscrow(enabled: boolean): EscrowState {
  const [config, setConfig] = useState<EscrowConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);

  useEffect(() => {
    if (!enabled) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void fetchIgniteEscrowConfig({ apiBase: IGNITE_BASE })
      .then(c => { if (!cancelled) { setConfig(c); setError(null); } })
      .catch((e: unknown) => { if (!cancelled) setError(describeIgniteFailure(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [enabled]);

  return { loading, config, error };
}

/** The chains that will take this asset, and what a deposit of it needs. */
export function useDepositRoutes(config: EscrowConfig | null, symbol: string): {
  readonly rails: readonly EscrowRail[];
  readonly answerFor: (chainId: number) => DepositAnswer;
} {
  const rails = useMemo(() => railsAccepting(config, symbol), [config, symbol]);
  const answerFor = useMemo(
    () => (chainId: number): DepositAnswer => depositTargetFor(config, symbol, chainId),
    [config, symbol],
  );
  return { rails, answerFor };
}

/** Every asset symbol any enabled rail will take, sorted. */
export function depositableSymbols(config: EscrowConfig | null): readonly string[] {
  const out = new Set<string>();
  for (const rail of config?.rails ?? []) {
    if (!rail.depositsEnabled) continue;
    for (const asset of rail.assets) out.add(asset.symbol.toUpperCase());
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}
