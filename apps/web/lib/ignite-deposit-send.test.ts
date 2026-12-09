/**
 * The refusals in front of a deposit send.
 *
 * This is the only place in the Ignite work where the wallet moves funds to
 * an address it was handed by a remote config, so each of these is a
 * refusal rather than a warning, and each is worth a test of its own.
 */
import { describe, expect, it } from 'vitest';
import type { DepositTarget } from '@thanos/sdk-core';
import { chainSupport, depositSendProblems } from './ignite-deposit-send';

const ETH_USDC: DepositTarget = {
  symbol: 'USDC', chain: 'ethereum', chainId: 1,
  escrowAddress: '0x01dDd01Ba9C32795a39cfDa71184958d47E0a08E',
  tokenAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  native: false, decimals: 6, confirmations: 12, minimumHuman: '5',
};

describe('what stops a deposit send', () => {
  it('allows a complete route on a chain this wallet signs for', () => {
    expect(depositSendProblems(ETH_USDC, '25')).toEqual([]);
    expect(chainSupport(ETH_USDC)?.name).toBe('Ethereum');
  });

  it('refuses an amount below Ignite’s published minimum', () => {
    // On-chain this transfer would succeed and simply not be credited.
    expect(depositSendProblems(ETH_USDC, '4.999')[0]).toMatch(/smallest USDC deposit on ethereum is 5/);
    expect(depositSendProblems(ETH_USDC, '5')).toEqual([]);
  });

  it('refuses nothing, zero and nonsense', () => {
    expect(depositSendProblems(ETH_USDC, '')).toEqual(['Enter an amount.']);
    expect(depositSendProblems(ETH_USDC, 'abc')).toEqual(['Enter an amount.']);
    expect(depositSendProblems(ETH_USDC, '0')).toContain('The amount must be above zero.');
  });

  it('refuses a chain this wallet cannot sign on', () => {
    const elsewhere = { ...ETH_USDC, chain: 'sui', chainId: 999999 };
    expect(chainSupport(elsewhere)).toBeNull();
    expect(depositSendProblems(elsewhere, '25')[0]).toMatch(/cannot sign on sui \(chain 999999\)/);
  });

  /* depositTargetFor already refuses a token with no contract, so this can
     only be reached by a caller that built a target by hand — which is
     exactly when a second check earns its place. */
  it('refuses a token route with no contract address', () => {
    const noContract = { ...ETH_USDC, tokenAddress: null };
    expect(depositSendProblems(noContract, '25')).toContain('Ignite published no token contract for this route.');
  });

  it('refuses when there is no route at all', () => {
    expect(depositSendProblems(null, '25')).toEqual(['Pick an asset and a chain Ignite can take.']);
  });

  it('allows the chain’s own coin, which needs no contract', () => {
    const litho: DepositTarget = {
      symbol: 'LITHO', chain: 'lithosphere', chainId: 9005,
      escrowAddress: '0x645F6b116a33b3939541063ffc7a42D4E34F8Fdd',
      tokenAddress: null, native: true, decimals: 18, confirmations: 12, minimumHuman: '0.1',
    };
    expect(depositSendProblems(litho, '1')).toEqual([]);
  });
});
