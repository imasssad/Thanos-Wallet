/**
 * Sending a deposit into Ignite from the phone.
 *
 * The refusals come from the shared copy of sdk-core's escrow module; what
 * is here is the part only this build knows — which chains it can sign on,
 * and how it signs. Signing uses lib/signer.ts with the active account's HD
 * path, the same path every other send on this app takes.
 */
import { useCallback, useState } from 'react';
import { parseUnits } from 'ethers';
import { depositSendRefusals, type DepositTarget } from './swaps/ignite-escrow';
import { EXT_EVM_CHAINS } from './evm-external';
import { getActiveAccountIndex } from './accounts';
import { hasSeed, signAndBroadcast, transferErc20 } from './signer';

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

function activeHdPath(): string {
  return `m/44'/60'/0'/0/${getActiveAccountIndex()}`;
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
    if (!hasSeed()) { setError('Unlock the wallet first.'); return; }

    setBusy(true);
    setError(null);
    setResult(null);
    try {
      let units: bigint;
      try { units = parseUnits(amount.trim(), target.decimals); }
      catch { throw new Error('Enter a valid amount'); }

      const signChain = { chainId: target.chainId, rpcUrl: chain.rpcUrl };
      const hash = target.native
        ? await signAndBroadcast(activeHdPath(), { to: target.escrowAddress, value: units }, signChain)
        : await transferErc20(
          activeHdPath(),
          { tokenAddress: target.tokenAddress as string, to: target.escrowAddress, amount: units },
          signChain,
        );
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
