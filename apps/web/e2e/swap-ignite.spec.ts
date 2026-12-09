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
    // not after.
    await expect(page.getByText(/Trading isn’t open in the wallet yet/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/depositing\s+into Ignite’s custody/)).toBeVisible();
  });

  test('stays behind the server flag: off means the old placeholder', async ({ page }) => {
    await withIgnite(page, { enabled: false });
    await openSwap(page);
    await expect(page.getByText('Swap is coming soon')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel(/Amount of/)).toHaveCount(0);
  });
});
