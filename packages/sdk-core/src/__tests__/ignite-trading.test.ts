/**
 * The trading half of Ignite. These tests care about the places where being
 * wrong costs the user money: a size that changes in transit, an order
 * placed twice, LAX the venue will not spend, and a rejection that arrives
 * dressed as an HTTP 200.
 */
import { describe, expect, it, vi } from 'vitest';
import { InvalidAmount } from '../swaps/amount';
import { IgniteUnavailable } from '../swaps/ignite-market-data';
import {
  IgniteTradingError,
  buildSiweMessage,
  cancelAllIgniteOrders,
  describeOrderRejection,
  describeTradingError,
  fetchIgniteNonce,
  fetchIgnitePortfolio,
  isMultipleOf,
  isSessionLive,
  placeIgniteOrder,
  signInToIgnite,
  spendableLaxBalance,
  toWireNumber,
  unspendableLaxBalances,
  validateOrderDraft,
  type IgniteMarket,
  type IgnitePortfolio,
  type IgniteSession,
} from '../swaps/ignite-trading';

const LAX_CONTRACT = '0x29147bEbb1C49C3a54aA464137611FE708886df3';

const MARKET: IgniteMarket = {
  symbol: 'LAX_USDC', type: 'spot', status: 'active', tradingEnabled: true,
  takerFeeBps: 10, makerFeeBps: 0,
  tickSize: '0.0001', sizeStep: '0.01', minOrderSize: '1', maxOrderSize: '1000',
  chainId: 9005, laxTokenAddress: LAX_CONTRACT,
};

const SESSION: IgniteSession = { token: 'tok', expiresAt: Date.now() + 3_600_000, address: '0x'.padEnd(42, 'a') };

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('toWireNumber', () => {
  it('passes values a double carries exactly', () => {
    expect(toWireNumber('0.1')).toBe(0.1);
    expect(toWireNumber('1000.25')).toBe(1000.25);
    expect(toWireNumber('0.10')).toBe(0.1);
  });

  it('refuses a value that would change in transit', () => {
    // 18 significant decimals: a double cannot hold this, and Ignite's API
    // takes JSON numbers, so the only safe answer is to refuse.
    expect(() => toWireNumber('0.123456789012345678', 'The size')).toThrow(InvalidAmount);
  });

  it('refuses anything that is not a decimal amount', () => {
    expect(() => toWireNumber('1e18')).toThrow(InvalidAmount);
    expect(() => toWireNumber('abc')).toThrow(InvalidAmount);
  });
});

describe('isMultipleOf', () => {
  it('is exact, not floating point', () => {
    expect(isMultipleOf('0.3', '0.1')).toBe(true);   // 0.3 / 0.1 is 2.9999… in a double
    expect(isMultipleOf('0.35', '0.1')).toBe(false);
    expect(isMultipleOf('10', '0.01')).toBe(true);
  });
});

describe('validateOrderDraft', () => {
  const base = { market: 'LAX_USDC', side: 'buy', type: 'limit', clientOrderId: 'k1' } as const;

  it('accepts an order that respects the market', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1.0044' }, MARKET)).toEqual([]);
  });

  it('catches the market constraints before the venue has to', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1.00445' }, MARKET))
      .toContain('The price must be a multiple of 0.0001.');
    expect(validateOrderDraft({ ...base, size: '10.005', price: '1.0044' }, MARKET))
      .toContain('The size must be a multiple of 0.01.');
    expect(validateOrderDraft({ ...base, size: '0.5', price: '1.0044' }, MARKET))
      .toContain('The smallest order on LAX_USDC is 1.');
    expect(validateOrderDraft({ ...base, size: '2000', price: '1.0044' }, MARKET))
      .toContain('The largest order on LAX_USDC is 1000.');
  });

  it('refuses a limit order with no price, and a sell funded by quote', () => {
    expect(validateOrderDraft({ ...base, size: '10' }, MARKET)).toContain('A limit order needs a price.');
    expect(validateOrderDraft({ market: 'LAX_USDC', side: 'sell', type: 'market', quoteAmount: '5', clientOrderId: 'k' }, MARKET))
      .toContain('Only a buy can be funded by quote amount.');
  });

  it('refuses an order with no idempotency key', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1', clientOrderId: '' }, MARKET))
      .toContain('This order has no idempotency key.');
  });

  it('says so when the market is not trading', () => {
    expect(validateOrderDraft({ ...base, size: '10', price: '1' }, { ...MARKET, tradingEnabled: false }))
      .toContain('LAX_USDC is not trading right now.');
  });
});

describe('LAX provenance', () => {
  const portfolio: IgnitePortfolio = {
    address: '0xabc', equity: '0', freeCollateral: '0',
    balances: [
      { asset: 'LAX', total: '100', available: '100', reserved: '0', chainId: 9005, tokenAddress: LAX_CONTRACT, provenance: 'chain' },
      { asset: 'LAX', total: '50', available: '50', reserved: '0', chainId: 1, tokenAddress: '0xbd79b7db', provenance: 'chain' },
      { asset: 'LAX', total: '7', available: '0', reserved: '0', chainId: null, tokenAddress: null, provenance: 'unresolved' },
      { asset: 'USDC', total: '20', available: '20', reserved: '0', chainId: 9005, tokenAddress: null, provenance: 'chain' },
    ],
  };

  it('spends only LAX proven against this market’s own contract', () => {
    const spendable = spendableLaxBalance(portfolio, MARKET);
    expect(spendable?.total).toBe('100');
  });

  it('matches the contract regardless of case', () => {
    const lower = { ...MARKET, laxTokenAddress: LAX_CONTRACT.toLowerCase() };
    expect(spendableLaxBalance(portfolio, lower)?.total).toBe('100');
  });

  it('never pools the other rows, and lists them as unspendable', () => {
    const left = unspendableLaxBalances(portfolio, MARKET);
    expect(left.map(b => b.total)).toEqual(['50', '7']);
  });

  it('has nothing spendable when the market names no LAX contract', () => {
    expect(spendableLaxBalance(portfolio, { ...MARKET, laxTokenAddress: null })).toBeNull();
  });
});

describe('sign-in', () => {
  it('builds the EIP-4361 message the user signs', () => {
    const msg = buildSiweMessage({
      domain: 'thanos.fi', address: '0x'.padEnd(42, 'b'), uri: 'https://thanos.fi',
      chainId: 9005, nonce: 'abc123', issuedAt: '2026-12-09T10:00:00.000Z',
    });
    expect(msg.split('\n')[0]).toBe('thanos.fi wants you to sign in with your Ethereum account:');
    expect(msg).toContain('Nonce: abc123');
    expect(msg).toContain('Chain ID: 9005');
    expect(msg).toContain('Issued At: 2026-12-09T10:00:00.000Z');
  });

  it('refuses to build a message for something that is not an address', () => {
    expect(() => buildSiweMessage({
      domain: 'thanos.fi', address: 'litho1xyz', uri: 'https://thanos.fi', chainId: 9005, nonce: 'n',
    })).toThrow(/Not an EVM address/);
  });

  it('signs the exact text it was handed, and keeps the session', async () => {
    const address = '0x'.padEnd(42, 'c');
    let signed = '';
    const fetchImpl = vi.fn(async (url: string, _init?: { body?: string }) => {
      if (url.endsWith('/api/auth/nonce')) return jsonResponse('nonce-42');
      return jsonResponse({ sessionToken: 'session-token' });
    });
    const session = await signInToIgnite({
      address, domain: 'thanos.fi', uri: 'https://thanos.fi', chainId: 9005,
      signMessage: async (m) => { signed = m; return '0xdeadbeef'; },
    }, { fetchImpl: fetchImpl as never });

    expect(signed).toContain('Nonce: nonce-42');
    expect(session.token).toBe('session-token');
    expect(session.address).toBe(address);
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    // The verify call carries the same message that was signed.
    const body = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body)) as { message: string };
    expect(body.message).toBe(signed);
  });

  it('refuses a wallet that returns no signature', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('n'));
    await expect(signInToIgnite({
      address: '0x'.padEnd(42, 'd'), domain: 'thanos.fi', uri: 'https://thanos.fi', chainId: 9005,
      signMessage: async () => '',
    }, { fetchImpl: fetchImpl as never })).rejects.toThrow(/no signature/);
  });

  it('reads a nonce as text, not JSON', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('plain-nonce'));
    await expect(fetchIgniteNonce({ fetchImpl: fetchImpl as never })).resolves.toBe('plain-nonce');
  });

  it('treats an expired session as no session', () => {
    expect(isSessionLive({ ...SESSION, expiresAt: Date.now() - 1 })).toBe(false);
    expect(isSessionLive({ ...SESSION, expiresAt: Date.now() + 30_000 })).toBe(false); // inside the slack
    expect(isSessionLive(SESSION)).toBe(true);
    expect(isSessionLive(null)).toBe(false);
  });
});

describe('placing orders', () => {
  it('sends the idempotency key and the numbers it validated', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: { body?: string }) => jsonResponse({
      accepted: true, orderId: 'o1', status: 'filled', filledSize: 10, fills: [],
    }));
    const result = await placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '10', price: '1.0044', clientOrderId: 'key-1' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    );
    const sent = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(sent).toMatchObject({ market: 'LAX_USDC', side: 'buy', type: 'limit', size: 10, price: 1.0044, clientOrderId: 'key-1', timeInForce: 'GTC' });
    expect(result.orderId).toBe('o1');
    expect(result.filledSize).toBe('10');
  });

  it('never reaches the network with an order the market would refuse', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '0.5', price: '1.0044', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(IgniteTradingError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses to place anything without a live session', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'market', quoteAmount: '5', clientOrderId: 'k' },
      MARKET,
      { session: null, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(/Sign in to Ignite first/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('carries the venue’s own code out of a 400', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(
      { error: 'LAX origin not proven', code: 'LAX_PROVENANCE_REQUIRED' }, 400));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'sell', type: 'limit', size: '10', price: '1', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toMatchObject({ code: 'LAX_PROVENANCE_REQUIRED', status: 400 });
  });

  it('reports a geo block as unavailable, not as a refusal to act on', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 'RESTRICTED_JURISDICTION' }, 451));
    await expect(placeIgniteOrder(
      { market: 'LAX_USDC', side: 'buy', type: 'limit', size: '10', price: '1', clientOrderId: 'k' },
      MARKET,
      { session: SESSION, fetchImpl: fetchImpl as never },
    )).rejects.toThrow(IgniteUnavailable);
  });
});

describe('reading the account', () => {
  it('prefers the exact ledger strings over the numbers beside them', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      address: '0xabc', equity: 1.5, freeCollateral: 1.5,
      balances: [{
        asset: 'LAX', amount: 0.30000000000000004, total: 0.30000000000000004, reserved: 0,
        available: 0.1, amountExact: '0.3', availableExact: '0.1',
        chainId: 9005, tokenAddress: LAX_CONTRACT, provenance: 'chain',
      }],
    }));
    const p = await fetchIgnitePortfolio('0xabc', { session: SESSION, fetchImpl: fetchImpl as never });
    expect(p.balances[0].total).toBe('0.3');
    expect(p.balances[0].available).toBe('0.1');
  });

  it('rebuilds an amount from the fixed-18 integer when that is all there is', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      address: '0xabc', equity: 0, freeCollateral: 0,
      balances: [{
        asset: 'USDC', total: 1.23, reserved: 0, available: 1.23,
        amountRaw: '1230000000000000000', availableRaw: '1230000000000000000',
        chainId: null, tokenAddress: null, provenance: 'pooled',
      }],
    }));
    const p = await fetchIgnitePortfolio('0xabc', { session: SESSION, fetchImpl: fetchImpl as never });
    expect(p.balances[0].total).toBe('1.23');
  });

  it('lists the orders a cancel-all actually cancelled', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      cancelled: [{ id: 'a', market: 'LAX_USDC', status: 'cancelled' }, { id: 'b', market: 'LAX_USDC', status: 'cancelled' }],
      count: 2,
    }));
    await expect(cancelAllIgniteOrders({ session: SESSION, fetchImpl: fetchImpl as never })).resolves.toEqual(['a', 'b']);
  });
});

describe('wording', () => {
  it('explains the LAX provenance refusal in terms a user can act on', () => {
    const msg = describeTradingError(new IgniteTradingError('no', 'LAX_PROVENANCE_REQUIRED', 400));
    expect(msg).toContain('came from somewhere else');
  });

  it('catches a rejection that arrived as a 200', () => {
    expect(describeOrderRejection({
      accepted: false, orderId: 'o', status: 'rejected', filledSize: '0', fills: [],
      clientOrderId: null, rejectCode: 'POST_ONLY_WOULD_CROSS', rejectReason: null,
    })).toContain('post-only');
    expect(describeOrderRejection({
      accepted: true, orderId: 'o', status: 'filled', filledSize: '1', fills: [],
      clientOrderId: null, rejectCode: null, rejectReason: null,
    })).toBeNull();
  });
});
