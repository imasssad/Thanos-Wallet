import { test, expect, type Page } from '@playwright/test';
import { createWallet } from './helpers';

/**
 * The Swap screen's live prices.
 *
 * Ignite has no quote endpoint, so the number on this screen is walked out
 * of the order book in the browser. These fixtures are the shapes the live
 * API actually returns (checked 2026-12-08), including the awkward one:
 * LAX_USDC has asks and no bids at all, so it can be bought and not sold.
 * A screen that quoted zero there, or spun forever, would be worse than one
 * that says so.
 *
 * Everything is stubbed at the network edge: no test should depend on a
 * third party's liquidity, and Ignite geo-blocks the authenticated API from
 * our CI anyway.
 */

const PAIRS = [
  { ticker_id: 'LAX_USDC', base_currency: 'LAX', target_currency: 'USDC', pool_id: 'ignite:lax_usdc', type: 'spot', status: 'active', trade_url: 'https://ignite.trade/trade/LAX_USDC' },
  { ticker_id: 'JOT_LAX',  base_currency: 'JOT', target_currency: 'LAX',  pool_id: 'ignite:jot_lax',  type: 'spot', status: 'active', trade_url: 'https://ignite.trade/trade/JOT_LAX' },
];

/** The live LAX_USDC book: deep asks, no bids. */
const LAX_USDC = {
  ticker_id: 'LAX_USDC',
  timestamp: '1700050000123',
  bids: [] as Array<[string, string]>,
  asks: [['1.0044016', '84529.34320687'], ['1.005', '3898333.44703564']] as Array<[string, string]>,
};

/** A deliberately shallow book, to exercise the partial-fill warning. */
const JOT_LAX = {
  ticker_id: 'JOT_LAX',
  timestamp: '1700050000123',
  bids: [['0.09', '10']] as Array<[string, string]>,
  asks: [['0.1', '10']] as Array<[string, string]>,
};

/** Ignite's own markets, as the trading API lists them. */
const MARKETS = [{
  symbol: 'LAX_USDC', type: 'spot', status: 'active', tradingEnabled: true,
  feeBps: 10, takerFeeBps: 10, makerFeeBps: 0,
  tickSize: 0.0001, sizeStep: 0.01, minOrderSize: 1, maxOrderSize: 100000,
  chainId: 9005, laxTokenAddress: '0x29147bEbb1C49C3a54aA464137611FE708886df3',
}];

const PORTFOLIO = {
  address: '0x0000000000000000000000000000000000000000',
  equity: 250, freeCollateral: 250,
  balances: [
    { asset: 'USDC', amount: 250, total: 250, reserved: 0, available: 250,
      amountExact: '250', availableExact: '250', chainId: 9005, tokenAddress: null, provenance: 'chain' },
  ],
  positions: [],
};

async function withIgnite(page: Page, opts: { enabled?: boolean } = {}): Promise<void> {
  await page.route('**/api/swap-providers', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ multx: true, ignite: opts.enabled ?? true }) }));
  await page.route('**/ignite/v1/market-data/pairs', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PAIRS) }));
  await page.route('**/ignite/v1/market-data/orderbook**', route => {
    const ticker = new URL(route.request().url()).searchParams.get('ticker_id');
    const book = ticker === 'JOT_LAX' ? JOT_LAX : LAX_USDC;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(book) });
  });
  // The trading API is a DIFFERENT host from the price proxy, and the wallet
  // probes it on every Swap screen. Aborted here so the price tests never
  // touch the network.
  //
  // NOTE this is the "nothing answered" state, not the CORS wall users
  // actually meet today. A CORS wall cannot be staged here: Playwright's
  // route.fulfill() is served to the page regardless of
  // access-control-allow-origin, and Sec-Fetch-Mode is not visible to a
  // route handler, so there is no way to let the opaque probe through while
  // failing the readable one. The branch that tells those two apart is
  // tested directly instead — classifyReachFailure in
  // packages/sdk-core/src/__tests__/ignite-trading.test.ts.
  await page.route('https://api.ignite.trade/**', route => route.abort('failed'));
}

/** As above, but with Ignite answering the browser — the state these screens
 *  reach the moment Ignite allows this origin. */
async function withIgniteTrading(page: Page, opts: { orders?: unknown[]; placeStatus?: number; placeBody?: unknown } = {}): Promise<void> {
  await withIgnite(page);
  await page.unroute('https://api.ignite.trade/**');
  await page.route('https://api.ignite.trade/v1/markets', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MARKETS) }));
  await page.route('https://api.ignite.trade/api/auth/nonce', route =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'nonce-for-test' }));
  await page.route('https://api.ignite.trade/api/auth/verify', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessionToken: 'test-session' }) }));
  await page.route('https://api.ignite.trade/v1/portfolio/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PORTFOLIO) }));
  await page.route('https://api.ignite.trade/v1/orders**', route => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: opts.placeStatus ?? 200,
        contentType: 'application/json',
        body: JSON.stringify(opts.placeBody ?? {
          accepted: true, orderId: 'order-1', status: 'filled', filledSize: 99.56, fills: [],
        }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ orders: opts.orders ?? [] }) });
  });
}

async function openSwap(page: Page): Promise<void> {
  await createWallet(page);
  await page.getByRole('button', { name: 'Swap' }).first().click();
}

test.describe('Swap — live Ignite prices', () => {
  test('prices an amount off the book and names the rate the user’s way round', async ({ page }) => {
    await withIgnite(page);
    await openSwap(page);

    // Opens on the side of LAX_USDC that has depth: USDC buys LAX.
    const amount = page.getByLabel(/Amount of/);
    await expect(amount).toBeVisible();
    await amount.fill('100');

    // 100 USDC at 1.0044016 clears the first ask: 99.561768917930835633 LAX.
    await expect(page.getByText('99.56176891…')).toBeVisible({ timeout: 15_000 });
    // The rate reads in the direction being traded — 1 USDC buys ~0.9956 LAX,
    // not the market's 1.0044 quote-per-base.
    await expect(page.getByText(/1\s+USDC\s+≈\s+0\.99561768/)).toBeVisible();
    await expect(page.getByText(/1\.0044016\s+USDC per LAX/)).toBeVisible();
  });

  test('says which side is empty instead of quoting zero', async ({ page }) => {
    await withIgnite(page);
    await openSwap(page);
    await page.getByLabel(/Amount of/).fill('100');
    await expect(page.getByText('99.56176891…')).toBeVisible({ timeout: 15_000 });

    // Flip to selling LAX: that book has no bids at all.
    await page.getByRole('button', { name: 'Swap direction' }).click();
    await expect(page.getByText(/no buyers for LAX → USDC/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('99.56176891…')).toHaveCount(0);
  });

  test('warns when the book is too thin to fill the whole amount', async ({ page }) => {
    await withIgnite(page);
    await openSwap(page);
    // JOT_LAX: 10 JOT offered at 0.1 LAX, so 5 LAX buys the lot and 1 LAX of
    // the spend has nowhere to go.
    await page.getByLabel('Swap from').selectOption('LAX');
    await page.getByLabel('Swap to').selectOption('JOT');
    await page.getByLabel(/Amount of/).fill('2');
    await expect(page.getByText(/This book is thin/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/only 1 LAX of your amount would fill/)).toBeVisible();
  });

  test('says plainly that trading is not open yet', async ({ page }) => {
    await withIgnite(page);
    await openSwap(page);
    // A wallet that sends funds to a custodial venue has to say so before,
    // not after. Which sentence it uses depends on whether the browser can
    // reach the trading API at all; withIgnite() leaves it as users have it.
    await expect(page.getByText(/can’t reach its trading API from this device/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/depositing\s+into Ignite’s custody/)).toBeVisible();
  });

  test('stays behind the server flag: off means the old placeholder', async ({ page }) => {
    await withIgnite(page, { enabled: false });
    await openSwap(page);
    await expect(page.getByText('Swap is coming soon')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel(/Amount of/)).toHaveCount(0);
  });
});

test.describe('Swap — trading on Ignite', () => {
  test('offers no sign-in it cannot honour, and still shows prices', async ({ page }) => {
    await withIgnite(page);
    await openSwap(page);
    // Whatever the reason, the screen must not claim the region is the
    // problem when it has not heard that from Ignite.
    await expect(page.getByText(/can’t reach its trading API from this device/)).toBeVisible();
    await expect(page.getByText(/isn’t available in your region/)).toHaveCount(0);
    // The price half keeps working regardless.
    await page.getByLabel(/^Amount of /).fill('100');
    await expect(page.getByText('Book levels used')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in to Ignite' })).toHaveCount(0);
  });

  test('says the region is blocked only when Ignite says so', async ({ page }) => {
    await withIgnite(page);
    // A 451 the browser is allowed to read: the geo case, once Ignite serves
    // our origin. The wording has to change with it.
    await page.unroute('https://api.ignite.trade/**');
    await page.route('https://api.ignite.trade/**', route => route.fulfill({
      status: 451,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ error: 'blocked', code: 'RESTRICTED_JURISDICTION' }),
    }));
    await openSwap(page);
    await expect(page.getByText(/Trading isn’t available in your region/)).toBeVisible();
    await expect(page.getByText(/Trading isn’t open in this browser yet/)).toHaveCount(0);
  });

  test('reports a pause as a pause, with the venue’s own reason', async ({ page }) => {
    await withIgnite(page);
    await page.unroute('https://api.ignite.trade/**');
    await page.route('https://api.ignite.trade/**', route => route.fulfill({
      status: 503,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ error: 'paused', code: 'OPERATIONAL_PAUSED' }),
    }));
    await openSwap(page);
    await expect(page.getByText(/isn’t accepting orders right now/)).toBeVisible();
    await expect(page.getByText(/paused trading/)).toBeVisible();
    await expect(page.getByText(/isn’t available in your region/)).toHaveCount(0);
  });

  test('signs in, shows the venue’s balance, and places a market order', async ({ page }) => {
    const signed: string[] = [];
    await withIgniteTrading(page);
    page.on('request', r => {
      if (r.url().endsWith('/api/auth/verify')) signed.push(String(r.postData()));
    });
    await openSwap(page);

    await page.getByRole('button', { name: 'Sign in to Ignite' }).click();
    await expect(page.getByText('Your Ignite account')).toBeVisible();
    await expect(page.getByText('250')).toBeVisible();

    await page.getByLabel(/^Amount of /).fill('100');
    await page.getByRole('button', { name: /Place buy order/ }).click();
    // The confirm step exists because a market order spends a real balance.
    await expect(page.getByText(/Spend 100 USDC on LAX/)).toBeVisible();
    await page.getByRole('button', { name: 'Confirm order' }).click();
    await expect(page.getByText(/Order filled/)).toBeVisible();

    // What was signed is an EIP-4361 message carrying Ignite's own nonce.
    expect(signed.length).toBe(1);
    const body = JSON.parse(signed[0]) as { message: string; signature: string };
    expect(body.message).toContain('Nonce: nonce-for-test');
    expect(body.message).toContain('wants you to sign in with your Ethereum account:');
    expect(body.signature).toMatch(/^0x[0-9a-f]+$/i);
  });

  test('explains a LAX provenance refusal instead of showing a raw 400', async ({ page }) => {
    await withIgniteTrading(page, {
      placeStatus: 400,
      placeBody: { error: 'LAX origin not proven', code: 'LAX_PROVENANCE_REQUIRED' },
    });
    await openSwap(page);
    await page.getByRole('button', { name: 'Sign in to Ignite' }).click();
    await expect(page.getByText('Your Ignite account')).toBeVisible();
    await page.getByLabel(/^Amount of /).fill('100');
    await page.getByRole('button', { name: /Place buy order/ }).click();
    await page.getByRole('button', { name: 'Confirm order' }).click();
    await expect(page.getByText(/only trade LAX it can trace/)).toBeVisible();
  });

  test('lists an open order and cancels it', async ({ page }) => {
    await withIgniteTrading(page, {
      orders: [{
        id: 'o-9', market: 'LAX_USDC', side: 'sell', type: 'limit', status: 'resting',
        price: 1.2, size: 10, filledSize: 0, remainingSize: 10, clientOrderId: null,
        timeInForce: 'GTC', postOnly: false,
        createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:00:00.000Z',
      }],
    });
    const cancelled: string[] = [];
    await page.route('https://api.ignite.trade/v1/orders/o-9', route => {
      cancelled.push(route.request().method());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await openSwap(page);
    await page.getByRole('button', { name: 'Sign in to Ignite' }).click();
    await expect(page.getByText('Open orders')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).first().click();
    await expect.poll(() => cancelled).toEqual(['DELETE']);
  });
});
