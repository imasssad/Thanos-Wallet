'use client';
/**
 * Sending a deposit into Ignite from this wallet.
 *
 * This is the one place in the Ignite work where the wallet moves money on
 * the user's behalf, to an address that came from a remote config. So the
 * checks live here rather than in the screen, and they are refusals, not
 * warnings:
 *
 *   - the route must be one Ignite described completely (a chain, an
 *     escrow address, and either the chain's own coin or a token contract);
 *   - the chain must be one this wallet can actually sign for;
 *   - the amount must clear Ignite's published minimum, because a transfer
 *     below it succeeds on-chain and is not credited;
 *   - and the user must have seen the address and confirmed it.
 *
 * Nothing here knows the key: the signing worker holds it and signs the
 * transaction (lib/signer.ts).
 */
import { useCallback, useEffect, useState } from 'react';
import type { DepositTarget } from '@thanos/sdk-core';
import { depositAmountProblems } from '@thanos/sdk-core';
import { getEvmChain } from './evm-chains';
import { SendError, sendEvmToken, sendNativeEvm, type SendResult } from './signer';
import { getSignerAddress } from './signer-client';

export interface DepositSendState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly result: { hash: string; explorerUrl: string | null } | null;
  readonly confirmed: boolean;
  readonly send: (target: DepositTarget, amount: string) => Promise<void>;
  readonly reset: () => void;
}

/** The chain's own name in this wallet, or null if it cannot sign for it. */
export function chainSupport(target: DepositTarget | null): { name: string; explorerUrl: string } | null {
  if (!target) return null;
  const chain = getEvmChain(target.chainId);
  return chain ? { name: chain.name, explorerUrl: chain.explorerUrl } : null;
}

/**
 * Everything that would stop this deposit, in the order a user meets it.
 *
 * Returned as sentences rather than codes because every one of them is
 * shown next to a button that moves real funds.
 */
export function depositSendProblems(target: DepositTarget | null, amount: string): string[] {
  if (!target) return ['Pick an asset and a chain Ignite can take.'];
  const problems = [...depositAmountProblems(amount.trim(), target)];
  if (!chainSupport(target)) {
    problems.push(`This wallet cannot sign on ${target.chain} (chain ${target.chainId}), so it cannot send this deposit.`);
  }
  if (!target.native && !target.tokenAddress) {
    // depositTargetFor already refuses this; belt and braces before a send.
    problems.push('Ignite published no token contract for this route.');
  }
  return problems;
}

/** The address Ignite will credit — the account this wallet sends from. */
export function useSenderAddress(): string | null {
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getSignerAddress()
      .then(r => { if (!cancelled) setAddress(r.address); })
      .catch(() => { /* locked; the screen says so */ });
    return () => { cancelled = true; };
  }, []);
  return address;
}

export function useDepositSend(): DepositSendState {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ hash: string; explorerUrl: string | null } | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const send = useCallback(async (target: DepositTarget, amount: string) => {
    const problems = depositSendProblems(target, amount);
    if (problems.length) { setError(problems[0]); return; }

    setBusy(true);
    setError(null);
    setResult(null);
    setConfirmed(false);
    try {
      const sent: SendResult = target.native
        ? await sendNativeEvm({ chainId: target.chainId, recipient: target.escrowAddress, amount: amount.trim() })
        : await sendEvmToken({
          chainId: target.chainId,
          tokenAddress: target.tokenAddress as string,
          decimals: target.decimals,
          symbol: target.symbol,
          recipient: target.escrowAddress,
          amount: amount.trim(),
        });

      const explorer = chainSupport(target)?.explorerUrl ?? null;
      setResult({ hash: sent.hash, explorerUrl: explorer ? `${explorer.replace(/\/$/, '')}/tx/${sent.hash}` : null });

      // The hash is the deposit; the receipt only tells the user it landed.
      // A failure to read it is not a failure to send, so it never becomes
      // an error — it just leaves the row unconfirmed.
      void sent.wait()
        .then(r => { if (r.status === 1) setConfirmed(true); })
        .catch(() => { /* the explorer link is the fallback */ });
    } catch (e) {
      setError(e instanceof SendError ? e.message : e instanceof Error ? e.message : 'The deposit could not be sent.');
    } finally {
      setBusy(false);
    }
  }, []);

  const reset = useCallback(() => { setError(null); setResult(null); setConfirmed(false); }, []);

  return { busy, error, result, confirmed, send, reset };
}
