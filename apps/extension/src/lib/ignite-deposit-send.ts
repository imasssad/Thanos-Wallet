/**
 * Sending a deposit into Ignite from the extension.
 *
 * The refusals are sdk-core's, shared with every client; what is here is
 * the part only this build knows — which chains it can sign on, and how it
 * signs. The offscreen signer holds the key and broadcasts, so this module
 * never sees one.
 */
import { useCallback, useState } from 'react';
import { parseUnits } from 'ethers';
import { depositSendRefusals, type DepositTarget } from '@thanos/sdk-core';
import { EXT_EVM_CHAINS } from './evm-external';
import { signAndBroadcastTx, transferErc20 } from '../entrypoints/popup/offscreen-sign';

export interface DepositSendState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly result: { hash: string; explorerUrl: string | null } | null;
  readonly send: (target: DepositTarget, amount: string) => Promise<void>;
  readonly reset: () => void;
}

/** The chain's own name in this wallet, or null if it cannot sign for it. */
export function chainSupport(target: DepositTarget | null): { name: string; rpcUrl: string; explorerUrl: string } | null {
  if (!target) return null;
  const chain = EXT_EVM_CHAINS.find(c => c.chainId === target.chainId);
  return chain ? { name: chain.name, rpcUrl: chain.rpcUrl, explorerUrl: chain.explorerUrl } : null;
}

export function depositSendProblems(target: DepositTarget | null, amount: string): string[] {
  return depositSendRefusals(target, amount, { canSign: !!chainSupport(target) });
}

export function useDepositSend(): DepositSendState {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ hash: string; explorerUrl: string | null } | null>(null);

  const send = useCallback(async (target: DepositTarget, amount: string) => {
    const problems = depositSendProblems(target, amount);
    if (problems.length) { setError(problems[0]); return; }
    const chain = chainSupport(target);
    if (!chain) { setError('This wallet cannot sign on that chain.'); return; }

    setBusy(true);
    setError(null);
    setResult(null);
    try {
      let units: bigint;
      try { units = parseUnits(amount.trim(), target.decimals); }
      catch { throw new Error('Enter a valid amount'); }

      const hash = target.native
        ? await signAndBroadcastTx({
          tx: { to: target.escrowAddress, value: units.toString() },
          chainId: target.chainId,
          rpcUrl: chain.rpcUrl,
        })
        : await transferErc20({
          tokenAddress: target.tokenAddress as string,
          to: target.escrowAddress,
          amount: units,
          chainId: target.chainId,
          rpcUrl: chain.rpcUrl,
        });
      setResult({ hash, explorerUrl: `${chain.explorerUrl.replace(/\/$/, '')}/tx/${hash}` });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'The deposit could not be sent.');
    } finally {
      setBusy(false);
    }
  }, []);

  const reset = useCallback(() => { setError(null); setResult(null); }, []);
  return { busy, error, result, send, reset };
}
