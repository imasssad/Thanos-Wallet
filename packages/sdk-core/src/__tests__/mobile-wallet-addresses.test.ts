import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The mobile account sheet lists every wallet with its accounts' addresses.
 * Addresses for a wallet the app does not currently hold the seed for come
 * from a cache in lib/accounts.ts.
 *
 * Reported from iOS: after switching wallets, the sheet showed one wallet's
 * addresses under another wallet's name. A cached entry written against the
 * wrong wallet is indistinguishable from a correct one and was never
 * re-derived, so it persisted. These pin the cache's guarantees.
 *
 * apps/mobile is outside this workspace; its storage module is aliased to an
 * in-memory stub (vitest.config.ts), the same approach as the detached twins.
 */
// Both live outside this package's rootDir, so they are reached by a string
// specifier and typed locally — exactly as the detached-twin tests do. A
// static import or a `typeof import('../../../../apps/mobile/…')` would pull
// them into sdk-core's tsc project, which cannot resolve React Native.
const MOBILE_ACCOUNTS = '../../../../apps/mobile/lib/accounts';
const STORAGE_STUB = '../../test-stubs/async-storage';

type Addrs = Record<number, string>;
interface MobileAccounts {
  loadAccountsFromStorage(walletId?: string): Promise<void>;
  getWalletAddresses(walletId: string): Addrs;
  setWalletAddresses(walletId: string, addrs: Addrs): void;
  getWalletOrigin(walletId: string): 'created' | 'imported' | undefined;
  forgetWalletSettings(walletId: string): Promise<void>;
}
interface Storage {
  getItem(k: string): Promise<string | null>;
  setItem(k: string, v: string): Promise<void>;
  clear(): Promise<void>;
}

const AsyncStorage = ((await import(/* @vite-ignore */ STORAGE_STUB)) as { default: Storage }).default;

const A0 = '0x1111111111111111111111111111111111111111';
const A1 = '0x2222222222222222222222222222222222222222';
const B0 = '0x3333333333333333333333333333333333333333';

async function freshModule(): Promise<MobileAccounts> {
  // The module keeps state in module scope; start each case from nothing.
  await AsyncStorage.clear();
  vi.resetModules();
  return (await import(/* @vite-ignore */ MOBILE_ACCOUNTS)) as MobileAccounts;
}

describe('mobile per-wallet address cache', () => {
  beforeEach(async () => { await AsyncStorage.clear(); });

  it('keeps each wallet\'s addresses to itself', async () => {
    const m = await freshModule();
    m.setWalletAddresses('w0', { 0: A0, 1: A1 });
    m.setWalletAddresses('wA', { 0: B0 });
    expect(m.getWalletAddresses('w0')).toEqual({ 0: A0, 1: A1 });
    expect(m.getWalletAddresses('wA')).toEqual({ 0: B0 });
    // A wallet nothing was written for has nothing — not another's.
    expect(m.getWalletAddresses('w2')).toEqual({});
  });

  it('drops addresses cached before the fix, once, and records the version', async () => {
    const m = await freshModule();
    // A device from before: w0 carries addresses that are really wA's.
    await AsyncStorage.setItem('thanos.wallet_meta', JSON.stringify({
      w0: { origin: 'created', addrs: { 0: B0 } },
      wA: { origin: 'imported', addrs: { 0: B0 } },
    }));

    await m.loadAccountsFromStorage('w0');
    // Both wallets' cached addresses are gone — a wrong one cannot be told
    // from a right one, so none is kept.
    expect(m.getWalletAddresses('w0')).toEqual({});
    expect(m.getWalletAddresses('wA')).toEqual({});
    // Everything else about the wallet survives the purge.
    expect(m.getWalletOrigin('w0')).toBe('created');
    expect(m.getWalletOrigin('wA')).toBe('imported');
    expect(await AsyncStorage.getItem('thanos.wallet_addrs_v')).toBe('2');

    // Re-derived addresses are kept, and a later load does not purge again.
    m.setWalletAddresses('w0', { 0: A0 });
    await m.loadAccountsFromStorage('wA');
    await m.loadAccountsFromStorage('w0');
    expect(m.getWalletAddresses('w0')).toEqual({ 0: A0 });
  });

  it('a wallet removed from the vault takes its addresses with it', async () => {
    const m = await freshModule();
    m.setWalletAddresses('w0', { 0: A0 });
    m.setWalletAddresses('wA', { 0: B0 });
    await m.forgetWalletSettings('wA');
    expect(m.getWalletAddresses('wA')).toEqual({});
    expect(m.getWalletAddresses('w0')).toEqual({ 0: A0 });
  });
});
