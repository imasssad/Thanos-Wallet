import { test, expect, type Page, type Route } from '@playwright/test';
import { AbiCoder, id } from 'ethers';
import {
  NATIVE_GATEWAY_ABI, NATIVE_LITHIC_GATEWAY, MAINNET_LAX, encodeLval, type LvalInput,
} from '../../../packages/sdk-core/src/clients/native-lithic';
import { createWallet } from './helpers';

/**
 * The Lithic LAX on LITHO mainnet: the dashboard reads it through the native
 * gateway and shows it as its own row. The mainnet RPC (the same-origin
 * /rpc/litho proxy) is answered here like the live gateway — LVAL inside an
 * ABI `bytes` wrapper.
 *
 * There was a second LAX, on the Makalu testnet, listed beside it whenever a
 * user had added Makalu as a custom network. It was removed on 2026-12-04 at
 * the client's request — Thanos ships the Lithic LAX and nothing else by that
 * name — and the second test here is what keeps it gone.
 */

const MAKALU = {
  chainId: 700777, name: 'Lithosphere Makalu', rpcUrl: 'https://rpc.litho.ai',
  nativeSymbol: 'LITHO', explorerUrl: 'https://makalu.litho.ai', custom: true,
};

type Req = { jsonrpc: string; id: number; method: string; params: Array<{ to?: string; data?: string }> };

/** A gateway-speaking RPC. `chainIdHex` is what eth_chainId answers, so the
 *  same fake serves mainnet (0x232d) and Makalu (0xab169). */
function gatewayRpc(opts: { chainIdHex: string; balance?: bigint; broken?: boolean }) {
  const gatewayCalls: string[] = [];
  const values: Record<string, LvalInput> = {
    'name()': { type: 'string', value: 'Lithosphere Algorithmic' },
    'symbol()': { type: 'string', value: 'LAX' },
    'decimals()': { type: 'u64', value: '18' },
    'balance_of(address)': { type: 'u256', value: opts.balance ?? 0n },
  };
  const answer = (req: Req) => {
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: req.id, result });
    if (req.method === 'eth_chainId') return ok(opts.chainIdHex);
    if (req.method === 'eth_blockNumber') return ok('0x1190000');
    if (req.method === 'eth_getBalance') return ok('0x0');
    if (req.method === 'eth_call' && req.params[0]?.to?.toLowerCase() === NATIVE_LITHIC_GATEWAY) {
      const [, selector] = NATIVE_GATEWAY_ABI.decodeFunctionData('call', req.params[0].data!);
      gatewayCalls.push(selector as string);
      if (opts.broken) return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'execution reverted' } };
      const sig = Object.keys(values).find((k) => id(k) === selector)!;
      return ok(AbiCoder.defaultAbiCoder().encode(['bytes'], [encodeLval([values[sig]])]));
    }
    return ok('0x');
  };
  const handler = async (route: Route) => {
    const body = route.request().postDataJSON() as Req | Req[];
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  };
  return { gatewayCalls, handler };
}

async function withMakalu(page: Page): Promise<void> {
  await page.addInitScript((chain) => {
    localStorage.setItem('thanos.custom_evm_chains.v1', JSON.stringify([chain]));
  }, MAKALU);
}

test.describe('Lithic LAX (LITHO mainnet)', () => {
  test('shows the mainnet LAX balance, read through the gateway', async ({ page }) => {
    const rpc = gatewayRpc({ chainIdHex: '0x232d', balance: 1234n * 10n ** 18n + 5n * 10n ** 17n });
    await page.route('**/rpc/litho', rpc.handler);
    await createWallet(page);

    // "view only" is gone: sends are on, so the row names its network and
    // the detail screen offers Send (see the next test).
    const row = page.getByRole('button').filter({ hasText: /Lithosphere native/ });
    await expect(row).toBeVisible();
    await expect(row).toContainText('1,234.5 LAX');
    // Read with the native signature through the gateway, never ERC-20 balanceOf.
    expect(rpc.gatewayCalls).toContain(id('balance_of(address)'));
    expect(rpc.gatewayCalls).not.toContain(id('balanceOf(address)'));

    await row.click();
    const screen = page.getByTestId('native-asset');
    await expect(screen).toContainText('1,234.5 LAX');
    // The detail screen is the clicked token's, not some other chain's: the
    // network and the contract are mainnet's.
    await expect(screen).toContainText('Lithosphere native');
    await expect(screen).toContainText(
      `${MAINNET_LAX.nativeTarget.slice(0, 8)}…${MAINNET_LAX.nativeTarget.slice(-6)}`,
    );
    // Send and Receive are here, because the wallet can do both with this
    // asset. Swap is not: no provider quotes the Lithic LAX.
    await expect(screen.getByRole('button', { name: /^send$/i })).toBeVisible();
    await expect(screen.getByRole('button', { name: /^receive$/i })).toBeVisible();
    await expect(screen.getByRole('button', { name: /swap/i })).toHaveCount(0);
  });

  /* The row said "view only" and its screen offered nothing, while the Send
     screen listed LAX and sent it. Whether Send shows is now the one check
     that decides whether it works: canSendLithic. */
  test('Send from the LAX screen opens the Send flow with LAX chosen', async ({ page }) => {
    const rpc = gatewayRpc({ chainIdHex: '0x232d', balance: 42n * 10n ** 18n });
    await page.route('**/rpc/litho', rpc.handler);
    await createWallet(page);

    await page.getByRole('button').filter({ hasText: /Lithosphere native/ }).first().click();
    await page.getByTestId('native-asset').getByRole('button', { name: /^send$/i }).click();

    // The Send screen, with this token already chosen. It reads "LAX ·
    // Lithic", not a bare "LAX": a user-added ERC-20 of that name is a
    // different asset, and sending to the wrong one loses the money.
    await expect(page.getByRole('combobox', { name: 'Send asset' })).toContainText('LAX · Lithic');
  });

  test('adding Makalu brings back no LAX row and no gateway read there', async ({ page }) => {
    const mainnet = gatewayRpc({ chainIdHex: '0x232d', balance: 10n ** 18n });
    const makalu  = gatewayRpc({ chainIdHex: '0xab169', balance: 7n * 10n ** 18n });
    await page.route('**/rpc/litho', mainnet.handler);
    await page.route('**/rpc/makalu', makalu.handler);
    await withMakalu(page);
    await createWallet(page);

    // Mainnet LAX is there…
    await expect(page.getByRole('button').filter({ hasText: /Lithosphere native/ }).first()).toBeVisible();
    await page.waitForTimeout(3_000);
    // …and the testnet one is not, however the user's networks are set up.
    await expect(page.getByText(/Makalu native/)).toHaveCount(0);
    expect(makalu.gatewayCalls).toHaveLength(0);
  });

  test('a failed read shows as unavailable, never as 0', async ({ page }) => {
    const rpc = gatewayRpc({ chainIdHex: '0x232d', broken: true });
    await page.route('**/rpc/litho', rpc.handler);
    await createWallet(page);

    const row = page.getByRole('button').filter({ hasText: /Lithosphere native · balance unavailable/ });
    await expect(row).toBeVisible();
    await expect(row).not.toContainText('0 LAX');
    await row.click();
    // The detail screen is the ordinary one now, so it reports a failed
    // read in the ordinary screen's words. What matters is unchanged: it
    // never prints a zero, which would read as "you hold nothing".
    const detail = page.getByTestId('native-asset');
    await expect(detail).toContainText('balance unavailable');
    await expect(detail).toContainText('Couldn’t read the balance');
    await expect(detail).not.toContainText('0 LAX');
  });
});
