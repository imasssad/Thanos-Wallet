/**
 * Ignite's deposit rails.
 *
 * The fixture is the live /v1/escrow/config, trimmed (checked 2026-12-09):
 * the Lithosphere rail really does publish LAX with a null contract under
 * `standard: "ERC20"`, and the EVM rails really do carry the LAX contracts
 * our own registry holds. Both facts decide what a user may be told.
 */
import { describe, expect, it, vi } from 'vitest';
import { IgniteUnavailable } from '../swaps/ignite-market-data';
import {
  IGNITE_WITHDRAWAL_URL,
  IGNITE_WITHDRAWALS_UNSUPPORTED,
  depositAmountProblems,
  depositChainNote,
  depositTargetFor,
  fetchIgniteEscrowConfig,
  parseEscrowConfig,
  preferredDepositChain,
  railFor,
  railsAccepting,
} from '../swaps/ignite-escrow';

const LIVE = {
  rails: [
    {
      chain: 'lithosphere', standard: 'ERC20', depositsEnabled: true, withdrawalsEnabled: true,
      minDepositHuman: '0.1', confirmations: 12, feeTokenSymbol: 'IGNT',
      escrowAddress: '0x645F6b116a33b3939541063ffc7a42D4E34F8Fdd', chainId: 9005,
      assets: [
        { symbol: 'LITHO', address: '0x0000000000000000000000000000000000000000', decimals: 18, native: true },
        { symbol: 'LAX', address: null, decimals: 18, native: false },
      ],
    },
    {
      chain: 'lithosphereMakalu', standard: 'LEP100', depositsEnabled: false, withdrawalsEnabled: false,
      minDepositHuman: '1', confirmations: 3, escrowAddress: '0x589B315A43514B099acb09bca565C26389e9648B',
      chainId: 700777,
      assets: [{ symbol: 'USDC', address: null, decimals: 6, native: false }],
    },
    {
      chain: 'ethereum', standard: 'ERC20', depositsEnabled: true, withdrawalsEnabled: true,
      minDepositHuman: '5', confirmations: 12, escrowAddress: '0x01dDd01Ba9C32795a39cfDa71184958d47E0a08E',
      chainId: 1,
      assets: [
        { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, native: false },
        { symbol: 'LAX', address: '0xbd79b7db6f70979df7f4124e161eb3586085d140', decimals: 18, native: false },
        {
          symbol: 'DAI', listedByModule: true, address: '0x6b175474e89094c44da98b954eedeac495271d0f',
          decimals: 18, custodyUsdPrice: 0.99981, minimumDepositRaw: '5000000000000000000',
          maximumWithdrawalRaw: '10001900361068603034576', tokenProgram: null, native: false,
        },
      ],
    },
    {
      chain: 'bnb', standard: 'ERC20', depositsEnabled: true, withdrawalsEnabled: true,
      minDepositHuman: '5', confirmations: 15, escrowAddress: '0x4368ED53e2F31F5B3540369466E5775fD0422eDE',
      chainId: 56,
      assets: [{ symbol: 'LAX', address: '0x11125e44843170467a7955d29776d63760ea4b6e', decimals: 18, native: false }],
    },
  ],
};

const config = parseEscrowConfig(LIVE);

describe('parsing the rails', () => {
  it('reads the live shape, extras and all', () => {
    expect(config.rails).toHaveLength(4);
    const litho = railFor(config, 9005)!;
    expect(litho.escrowAddress).toBe('0x645F6b116a33b3939541063ffc7a42D4E34F8Fdd');
    expect(litho.confirmations).toBe(12);
    expect(litho.minDepositHuman).toBe('0.1');
    expect(litho.assets.map(a => a.symbol)).toEqual(['LITHO', 'LAX']);
  });

  it('keeps a per-asset minimum where the rail sets one', () => {
    const dai = railFor(config, 1)!.assets.find(a => a.symbol === 'DAI')!;
    expect(dai.minimumRaw).toBe('5000000000000000000');
  });

  it('refuses a rail whose escrow address is not an address', () => {
    expect(() => parseEscrowConfig({ rails: [{ ...LIVE.rails[0], escrowAddress: 'litho1xyz' }] }))
      .toThrow(/escrowAddress/);
    expect(() => parseEscrowConfig({ rails: [{ ...LIVE.rails[0], escrowAddress: null }] }))
      .toThrow(/escrowAddress/);
  });

  it('refuses an asset with implausible precision', () => {
    expect(() => parseEscrowConfig({
      rails: [{ ...LIVE.rails[0], assets: [{ symbol: 'X', address: null, decimals: 99, native: false }] }],
    })).toThrow(/decimals/);
  });
});

describe('what a user can be told to deposit', () => {
  it('gives a complete target for a token the rail names', () => {
    const answer = depositTargetFor(config, 'LAX', 1);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.target).toMatchObject({
      symbol: 'LAX',
      chain: 'ethereum',
      escrowAddress: '0x01dDd01Ba9C32795a39cfDa71184958d47E0a08E',
      tokenAddress: '0xbd79b7db6f70979df7f4124e161eb3586085d140',
      native: false,
      decimals: 18,
      confirmations: 12,
      minimumHuman: '5',
    });
  });

  it('gives a target for the chain’s own coin, with no token address', () => {
    const answer = depositTargetFor(config, 'LITHO', 9005);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.target.native).toBe(true);
    expect(answer.target.tokenAddress).toBeNull();
  });

  /* The one that matters: Ignite's Lithosphere rail lists LAX as an ERC-20
     with no contract, and the LAX on that chain is not an ERC-20 at all.
     Inviting someone to "just send LAX" there is how funds get lost. */
  /* Ignite asked for this in as many words (2026-12-11): "please wait for
     our message rather than watching the address field, because the first
     phase is for test accounts only". So the hold, not the missing address,
     is what refuses this route — and it keeps refusing once the address
     lands, which is the whole point. */
  it('holds Lithosphere LAX shut, and keeps holding once a contract appears', () => {
    const answer = depositTargetFor(config, 'LAX', 9005);
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.refusal.code).toBe('HELD');
    expect(answer.refusal.reason).toMatch(/isn’t taking LAX deposits on Lithosphere yet/);

    // The test-accounts phase, as Ignite will publish it: an address on the
    // Lithosphere rail. A config-driven wallet would open the route here.
    const opened = parseEscrowConfig({
      rails: LIVE.rails.map(r => (r.chainId !== 9005 ? r : {
        ...r,
        assets: r.assets.map(a => (a.symbol !== 'LAX' ? a : { ...a, address: '0x29147bEbb1C49C3a54aA464137611FE708886df3' })),
      })),
    });
    const after = depositTargetFor(opened, 'LAX', 9005);
    expect(after.ok).toBe(false);
    if (after.ok) return;
    expect(after.refusal.code).toBe('HELD');

    // Every other asset on that rail is unaffected by the hold.
    expect(depositTargetFor(opened, 'LITHO', 9005).ok).toBe(true);
  });

  it('refuses a disabled rail and an asset that is not on it', () => {
    expect(depositTargetFor(config, 'USDC', 700777)).toMatchObject({ ok: false, refusal: { code: 'DEPOSITS_DISABLED' } });
    expect(depositTargetFor(config, 'USDC', 56)).toMatchObject({ ok: false, refusal: { code: 'ASSET_NOT_ON_RAIL' } });
    expect(depositTargetFor(config, 'LAX', 8453)).toMatchObject({ ok: false, refusal: { code: 'NO_RAIL' } });
    expect(depositTargetFor(null, 'LAX', 1)).toMatchObject({ ok: false, refusal: { code: 'NO_RAIL' } });
  });

  it('lists only the chains actually taking an asset', () => {
    expect(railsAccepting(config, 'LAX').map(r => r.chainId)).toEqual([9005, 1, 56]);
    expect(railsAccepting(config, 'usdc').map(r => r.chainId)).toEqual([1]);
  });

  it('takes the larger of the rail and per-asset minimums', () => {
    const answer = depositTargetFor(config, 'DAI', 1);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    // Rail says 5, the asset says 5000000000000000000 raw (= 5) — same here,
    // and the comparison must be on value, not string length.
    expect(answer.target.minimumHuman).toBe('5');
  });
});

describe('deposit amounts', () => {
  const target = (() => {
    const a = depositTargetFor(config, 'LAX', 1);
    if (!a.ok) throw new Error('fixture');
    return a.target;
  })();

  it('catches an amount below the venue’s minimum before it is sent', () => {
    expect(depositAmountProblems('1', target)[0]).toMatch(/smallest LAX deposit on ethereum is 5/);
    expect(depositAmountProblems('5', target)).toEqual([]);
    expect(depositAmountProblems('5.000001', target)).toEqual([]);
  });

  it('catches nothing, zero and nonsense', () => {
    expect(depositAmountProblems('', target)).toEqual(['Enter an amount.']);
    expect(depositAmountProblems('abc', target)).toEqual(['Enter an amount.']);
    expect(depositAmountProblems('0', target)).toContain('The amount must be above zero.');
  });
});

describe('fetching', () => {
  it('reads the config from the public route', async () => {
    const fetchImpl = vi.fn(async (_url: string) => ({
      ok: true, status: 200, headers: { get: () => null }, json: async () => LIVE,
    }));
    const c = await fetchIgniteEscrowConfig({ fetchImpl: fetchImpl as never });
    expect(c.rails).toHaveLength(4);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.ignite.trade/v1/escrow/config');
  });

  it('reports a geo block as unavailable rather than an empty config', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false, status: 451, headers: { get: () => null }, json: async () => ({}),
    }));
    await expect(fetchIgniteEscrowConfig({ fetchImpl: fetchImpl as never })).rejects.toThrow(IgniteUnavailable);
  });
});

describe('withdrawals', () => {
  it('says why the wallet cannot make one, rather than implying it is unfinished', () => {
    /* Settled by Ignite (2026-12-11): no public endpoint, none planned,
       because a withdrawal takes a 2FA code and a signature on their site.
       So the sentence names the page to go to rather than implying the
       wallet will catch up later. */
    expect(IGNITE_WITHDRAWALS_UNSUPPORTED).toMatch(/2FA/);
    expect(IGNITE_WITHDRAWALS_UNSUPPORTED).toContain(IGNITE_WITHDRAWAL_URL);
    // The rails advertise withdrawals; per Ignite that means the network is
    // open for withdrawals THERE, not that an API exists here.
    expect(railFor(config, 1)!.withdrawalsEnabled).toBe(true);
  });
});

/* Ignite's own account of where LAX can be spent (2026-12-10): one balance
   row per chain and token, never merged, and a market only spends LAX from
   its own chain. Deposited on the wrong chain it is credited, refused by
   the market the user wanted, and the wallet cannot withdraw it. */
describe('which chain to deposit on', () => {
  const usable = (chainId: number) => depositTargetFor(config, 'LAX', chainId).ok;
  const laxRails = railsAccepting(config, 'LAX');

  it('warns that LAX only trades on the chain it was deposited on', () => {
    const answer = depositTargetFor(config, 'LAX', 1);
    if (!answer.ok) throw new Error('expected a target');
    const note = depositChainNote(answer.target);
    expect(note).toMatch(/LAX deposited on ethereum only trades in Ignite’s ethereum markets/);
  });

  it('names the chain actually being deposited on', () => {
    const answer = depositTargetFor(config, 'LAX', 56);
    if (!answer.ok) throw new Error('expected a target');
    expect(depositChainNote(answer.target)).toMatch(/on bnb only trades/);
  });

  it('says nothing for an asset the rule does not apply to', () => {
    const answer = depositTargetFor(config, 'USDC', 1);
    if (!answer.ok) throw new Error('expected a target');
    expect(depositChainNote(answer.target)).toBeNull();
  });

  it('offers the market’s own chain first', () => {
    // A chain 56 market: BNB Chain LAX is the only LAX it will spend.
    expect(preferredDepositChain(laxRails, usable, 56)).toBe(56);
    expect(preferredDepositChain(laxRails, usable, 1)).toBe(1);
  });

  it('does not offer a chain Ignite cannot take the asset on, even for its own market', () => {
    // Lithosphere LAX has no contract published, so a Lithosphere market
    // must not steer a deposit there.
    expect(usable(9005)).toBe(false);
    expect(preferredDepositChain(laxRails, usable, 9005)).not.toBe(9005);
    expect(usable(preferredDepositChain(laxRails, usable, 9005)!)).toBe(true);
  });

  it('falls back to the first usable chain when the market names none', () => {
    const first = laxRails.find(r => usable(r.chainId))!.chainId;
    expect(preferredDepositChain(laxRails, usable, null)).toBe(first);
    expect(preferredDepositChain(laxRails, usable, undefined)).toBe(first);
    expect(preferredDepositChain(laxRails, usable, 8453)).toBe(first);   // no Base rail in this fixture
  });

  it('answers null when there are no rails at all', () => {
    expect(preferredDepositChain([], usable, 1)).toBeNull();
  });

  it('says Lithosphere LAX is opening in stages, rather than sending the user to ask', () => {
    const answer = depositTargetFor(config, 'LAX', 9005);
    if (answer.ok) throw new Error('expected a refusal');
    expect(answer.refusal.reason).toMatch(/opening in stages/);
    expect(answer.refusal.reason).not.toMatch(/Ask Ignite/);
  });
});
