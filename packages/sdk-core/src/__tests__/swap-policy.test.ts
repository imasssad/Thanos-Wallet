import { describe, it, expect } from 'vitest';
import {
  toScaledBigInt, compareDecimalStrings, byLargestAmount, isPositiveAmount, InvalidAmount,
} from '../swaps/amount';
import {
  validateQuote, validateIgniteQuote, assertNoErrorEnvelope, SwapResponseInvalid,
} from '../swaps/validate';
import {
  parseSwapProviderFlags, createSwapProviderFlagSource, DEFAULT_SWAP_PROVIDER_FLAGS,
} from '../swaps/provider-flags';
import { describeQuoteFailure, describePartialFailure } from '../swaps/messages';

const rejected = (message: string): PromiseSettledResult<unknown> =>
  ({ status: 'rejected', reason: new Error(message) });
const fulfilled: PromiseSettledResult<unknown> = { status: 'fulfilled', value: {} };

describe('exact amount maths', () => {
  it('compares values a double would get wrong', () => {
    // Both parse to the same double; they are not the same amount.
    const a = '1000000000000000000.000000000000000001';
    const b = '1000000000000000000.000000000000000002';
    expect(Number(a) === Number(b)).toBe(true);          // the old comparison
    expect(compareDecimalStrings(a, b)).toBe(-1);        // the new one
  });

  it('sorts the larger payout first, exactly', () => {
    const rows = [
      { p: 'multx',  toAmount: '12.000000000000000001' },
      { p: 'ignite', toAmount: '12.000000000000000002' },
    ];
    rows.sort(byLargestAmount((r) => r.toAmount));
    expect(rows[0].p).toBe('ignite');
  });

  it('scales decimal strings without floating point', () => {
    expect(toScaledBigInt('1.5')).toBe(1_500_000_000_000_000_000n);
    expect(toScaledBigInt('0')).toBe(0n);
    expect(toScaledBigInt('-2.25', 2)).toBe(-225n);
  });

  it('refuses anything that is not a plain decimal, rather than reading it as zero', () => {
    for (const bad of ['1e18', '0x10', '1,000', ' ', '', 'NaN', 'Infinity', null, undefined, 12, {}]) {
      expect(() => toScaledBigInt(bad as unknown)).toThrow(InvalidAmount);
      expect(isPositiveAmount(bad as unknown)).toBe(false);
    }
    // Precision beyond the scale is refused, never silently truncated.
    expect(() => toScaledBigInt('0.0000000000000000001')).toThrow(InvalidAmount);
  });
});

describe('strict response validation', () => {
  const good = {
    quoteId: 'q1', from: 'LITHO', to: 'USDT', fromAmount: '10', toAmount: '62.5',
    rate: 6.25, feeFrom: '0.01', expiresAt: 1_900_000_000_000,
  };

  it('accepts a complete quote', () => {
    expect(validateIgniteQuote(good).toAmount).toBe('62.5');
  });

  it('refuses an error delivered inside a 2xx body', () => {
    // The dangerous case: HTTP 200 carrying an application error. Read
    // loosely, a custody hold would present to the user as a live quote.
    const hold = { ...good, error: 'Account on custody hold', code: 'CUSTODY_HOLD' };
    expect(() => validateIgniteQuote(hold)).toThrow(SwapResponseInvalid);
    try {
      assertNoErrorEnvelope(hold);
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as SwapResponseInvalid).code).toBe('CUSTODY_HOLD');
    }
  });

  it('refuses a rejected order sent as 200', () => {
    expect(() => assertNoErrorEnvelope({ accepted: false, rejectCode: 'FOK_NOT_FILLED' }))
      .toThrow(/FOK_NOT_FILLED/);
    expect(() => assertNoErrorEnvelope({ status: 'rejected', rejectReason: 'post-only would cross' }))
      .toThrow(/post-only would cross/);
  });

  it('refuses a quote with a missing or unreadable field instead of defaulting it', () => {
    const cases: Array<Record<string, unknown>> = [
      { ...good, quoteId: '' },
      { ...good, toAmount: 62.5 },          // number where a decimal string belongs
      { ...good, toAmount: '0' },           // pays out nothing
      { ...good, fromAmount: undefined },
      { ...good, rate: 'fast' },
      { ...good, feeFrom: null },
      { ...good, expiresAt: '2026' },
      { ...good, from: '' },
    ];
    for (const c of cases) expect(() => validateIgniteQuote(c)).toThrow(SwapResponseInvalid);
    for (const notObject of [null, 'quote', 42, []]) {
      expect(() => validateQuote(notObject, 'Ignite')).toThrow(SwapResponseInvalid);
    }
  });
});

describe('server-side provider flags', () => {
  it('defaults Ignite off and MultX on', () => {
    expect(DEFAULT_SWAP_PROVIDER_FLAGS).toEqual({ multx: true, ignite: false });
  });

  it('only a real boolean switches a provider on', () => {
    expect(parseSwapProviderFlags({ providers: { ignite: true } }).ignite).toBe(true);
    for (const truthy of ['true', 1, 'on', {}, []]) {
      expect(parseSwapProviderFlags({ providers: { ignite: truthy } }).ignite).toBe(false);
    }
    for (const junk of [null, undefined, 'nope', 42]) {
      expect(parseSwapProviderFlags(junk)).toEqual(DEFAULT_SWAP_PROVIDER_FLAGS);
    }
  });

  it('keeps the safe default when the server cannot be reached', async () => {
    const source = createSwapProviderFlagSource({
      apiBase: 'https://example.invalid/api',
      fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
    });
    expect(source.current().ignite).toBe(false);
    expect((await source.refresh()).ignite).toBe(false);   // never throws, never opens
  });

  it('a non-2xx answer does not enable anything', async () => {
    const source = createSwapProviderFlagSource({
      apiBase: 'https://example.test/api',
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({ providers: { ignite: true } }) })) as unknown as typeof fetch,
    });
    expect((await source.refresh()).ignite).toBe(false);
  });

  it('reads the server when it answers', async () => {
    const source = createSwapProviderFlagSource({
      apiBase: 'https://example.test/api',
      fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ providers: { multx: false, ignite: true } }) })) as unknown as typeof fetch,
    });
    expect(await source.refresh()).toEqual({ multx: false, ignite: true });
    expect(source.current().ignite).toBe(true);
  });
});

describe('what the user is told', () => {
  it('names the provider that failed instead of staying silent', () => {
    const msg = describePartialFailure(
      { enabled: true, label: 'Bridge', result: fulfilled },
      { enabled: true, label: 'DEX',    result: rejected('Ignite 404') },
    );
    expect(msg).toMatch(/DEX/);
    expect(msg).toMatch(/only route/);
  });

  it('says nothing about a provider that was switched off', () => {
    expect(describePartialFailure(
      { enabled: true,  label: 'Bridge', result: fulfilled },
      { enabled: false, label: 'DEX',    result: rejected('Ignite is switched off') },
    )).toBeNull();
  });

  it('always says something when nothing quoted', () => {
    expect(describeQuoteFailure(
      { enabled: true, label: 'Bridge', result: rejected('bridge down') },
      { enabled: true, label: 'DEX',    result: rejected('dex down') },
    )).toMatch(/Bridge \+ DEX unavailable/);
    // Everything off: still a message, and not one that blames a provider.
    expect(describeQuoteFailure(
      { enabled: false, label: 'Bridge', result: rejected('off') },
      { enabled: false, label: 'DEX',    result: rejected('off') },
    )).toMatch(/No swap route/);
  });
});
