/**
 * Signing in to Ignite and trading, from the desktop renderer.
 *
 * These calls go straight to api.ignite.trade. That is not a shortcut: Ignite
 * decides what a caller may do from the caller's IP, and this renderer runs
 * on the user's own machine, so the check reads the user. (The web app may
 * only proxy Ignite's public price routes for the same reason — a trade
 * routed through thanos.fi would answer that question with our server's
 * jurisdiction instead.)
 *
 * api.ignite.trade sends no CORS headers of its own, so the main process
 * rewrites them for this host, preflight included (src/main/index.ts). There
 * is nothing else to arrange: unlike a browser, this build can trade today.
 *
 * The session token lives in memory only. It is a bearer for a custodial
 * account, and a disk copy would outlive the unlocked wallet.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  IgniteTradingError,
  IgniteUnavailable,
  cancelIgniteOrder,
  describeTradingError,
  fetchIgniteMarkets,
  fetchIgniteOrders,
  fetchIgnitePortfolio,
  isSessionLive,
  placeIgniteOrder,
  signInToIgnite,
  type IgniteMarket,
  type IgniteOrder,
  type IgniteOrderResult,
  type IgnitePortfolio,
  type IgniteSession,
  type OrderDraft,
} from '@thanos/sdk-core';
import { getActiveAccountIndex } from './vault';

/** Ignite's own host; the main process makes its replies readable here. */
const TRADING_BASE = 'https://api.ignite.trade';

/** HD path for the active EVM account — matches wc-signer.ts's activeHdPath(). */
function activeHdPath(): string {
  return `m/44'/60'/0'/0/${getActiveAccountIndex()}`;
}

/** The main-process signer. The key never comes back across this bridge:
 *  the message goes in, a signature comes out. */
function signerBridge() {
  const bridge = typeof window === 'undefined' ? undefined : window.thanosDesktop?.signer;
  if (!bridge) throw new Error('The signer is unavailable — unlock the wallet first.');
  return bridge;
}

/** The unlocked wallet's EVM address, straight from the main process. */
export async function igniteSignerAddress(): Promise<string> {
  return signerBridge().address(activeHdPath());
}

/** The chain id put in the SIWE message. Lithosphere mainnet, the wallet's
 *  home chain; Ignite verifies the domain and the address, not this. */
const SIWE_CHAIN_ID = 9005;

/* ───────────────────────────── session store ───────────────────────────── */

let current: IgniteSession | null = null;
const listeners = new Set<() => void>();

function emit(): void { for (const l of listeners) l(); }

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setIgniteSession(session: IgniteSession | null): void {
  current = session;
  emit();
}

/** Forget the bearer. Called on sign-out, and on any 401 from the venue. */
export function clearIgniteSession(): void { setIgniteSession(null); }

/**
 * The live Ignite session, or null.
 *
 * Re-checked on an interval because an eight-hour token can expire while the
 * screen sits open, and a disabled button beats a failed order.
 */
export function useIgniteSession(): IgniteSession | null {
  const session = useSyncExternalStore(subscribe, () => current, () => null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!session) return;
    const t = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(t);
  }, [session]);
  return isSessionLive(session) ? session : null;
}

/* ───────────────────────────── reachability ───────────────────────────── */

export type IgniteReach =
  /** Still finding out. */
  | 'probing'
  /** The browser reached Ignite and may trade. */
  | 'ok'
  /** Ignite answered, and this location may not trade. */
  | 'restricted'
  /** The browser could not reach Ignite at all — almost always because
   *  api.ignite.trade sends no access-control-allow-origin for this host. */
  | 'blocked'
  /** Ignite is reachable but unwell. */
  | 'down';

/**
 * Whether this browser can talk to the trading API at all.
 *
 * A single unauthenticated GET is enough: a 401 still proves the request
 * left the browser and came back, which is the thing in doubt.
 */
export function useIgniteReach(enabled: boolean): { reach: IgniteReach; markets: readonly IgniteMarket[] } {
  const [reach, setReach] = useState<IgniteReach>(enabled ? 'probing' : 'blocked');
  const [markets, setMarkets] = useState<readonly IgniteMarket[]>([]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchIgniteMarkets({ apiBase: TRADING_BASE, timeoutMs: 8000 })
      .then(m => { if (!cancelled) { setMarkets(m); setReach('ok'); } })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof IgniteUnavailable) {
          setReach(e.code === 'RESTRICTED_JURISDICTION' ? 'restricted'
            : e.code === 'NETWORK' || e.code === 'TIMEOUT' ? 'blocked' : 'down');
          return;
        }
        // 401/403 are answers: the venue is reachable, it just wants a session.
        if (e instanceof IgniteTradingError) { setReach(e.status === 0 ? 'down' : 'ok'); return; }
        setReach('down');
      });
    return () => { cancelled = true; };
  }, [enabled]);

  return { reach, markets };
}

/* ───────────────────────────── sign-in ───────────────────────────── */

export interface SignInState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly signIn: () => Promise<void>;
  readonly signOut: () => void;
}

/**
 * SIWE sign-in with the wallet's own signer.
 *
 * The message is built in sdk-core and signed by the worker that holds the
 * key — this module never sees it.
 */
export function useIgniteSignIn(evmAddress: string | null | undefined): SignInState {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = useCallback(async () => {
    if (!evmAddress) { setError('Unlock the wallet first.'); return; }
    setBusy(true);
    setError(null);
    try {
      const session = await signInToIgnite({
        address: evmAddress,
        // A packaged build's own origin is file://, which is not a domain
        // Ignite can check, so the wallet names itself here instead.
        domain: 'thanos.fi',
        uri: 'https://thanos.fi',
        chainId: SIWE_CHAIN_ID,
        // ethers signs a string's UTF-8 bytes, which is exactly what
        // EIP-4361 asks for; the main process does the signing.
        signMessage: async (message) => signerBridge().personal(activeHdPath(), message),
      }, { apiBase: TRADING_BASE });
      setIgniteSession(session);
    } catch (e) {
      setError(describeIgniteFailure(e));
    } finally {
      setBusy(false);
    }
  }, [evmAddress]);

  return { busy, error, signIn, signOut: clearIgniteSession };
}

/* ───────────────────────────── account ───────────────────────────── */

export interface PortfolioState {
  readonly loading: boolean;
  readonly portfolio: IgnitePortfolio | null;
  readonly orders: readonly IgniteOrder[];
  readonly error: string | null;
  readonly refresh: () => void;
}

/** Balances and open orders for the signed-in wallet. */
export function useIgniteAccount(session: IgniteSession | null): PortfolioState {
  const [portfolio, setPortfolio] = useState<IgnitePortfolio | null>(null);
  const [orders, setOrders] = useState<readonly IgniteOrder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce(n => n + 1), []);

  useEffect(() => {
    if (!session) { setPortfolio(null); setOrders([]); setError(null); return; }
    let cancelled = false;
    setLoading(true);
    const options = { apiBase: TRADING_BASE, session };
    void Promise.all([
      fetchIgnitePortfolio(session.address, options),
      fetchIgniteOrders(options).catch(() => [] as IgniteOrder[]),
    ])
      .then(([p, o]) => { if (!cancelled) { setPortfolio(p); setOrders(o); setError(null); } })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof IgniteTradingError && e.status === 401) clearIgniteSession();
        setError(describeIgniteFailure(e));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [session, nonce]);

  return { loading, portfolio, orders, error, refresh };
}

/* ───────────────────────────── placing ───────────────────────────── */

export interface PlaceState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly result: IgniteOrderResult | null;
  readonly place: (draft: Omit<OrderDraft, 'clientOrderId'>, market: IgniteMarket | null) => Promise<void>;
  readonly cancel: (orderId: string) => Promise<void>;
  readonly reset: () => void;
}

/**
 * Place and cancel, with the idempotency key handled here.
 *
 * Ignite remembers a clientOrderId forever: the same key returns the first
 * order instead of placing a second. So a key is minted per attempt and kept
 * until that attempt resolves — a retry after a timeout reuses it and cannot
 * double-place, while the next order gets a fresh one.
 */
export function useIgnitePlacement(session: IgniteSession | null, onSettled: () => void): PlaceState {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<IgniteOrderResult | null>(null);
  const pendingKey = useRef<string | null>(null);

  const place = useCallback(async (draft: Omit<OrderDraft, 'clientOrderId'>, market: IgniteMarket | null) => {
    if (!session) { setError('Sign in to Ignite first.'); return; }
    setBusy(true);
    setError(null);
    setResult(null);
    const clientOrderId = pendingKey.current ?? newClientOrderId();
    pendingKey.current = clientOrderId;
    try {
      const r = await placeIgniteOrder({ ...draft, clientOrderId }, market, { apiBase: TRADING_BASE, session });
      setResult(r);
      pendingKey.current = null;   // this attempt is answered; the next is a new order
      onSettled();
    } catch (e) {
      if (e instanceof IgniteTradingError && e.status === 401) clearIgniteSession();
      // The key is deliberately KEPT on a failure: if the order did reach
      // Ignite, retrying with it returns that same order rather than a second.
      setError(describeIgniteFailure(e));
    } finally {
      setBusy(false);
    }
  }, [session, onSettled]);

  const cancel = useCallback(async (orderId: string) => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      await cancelIgniteOrder(orderId, { apiBase: TRADING_BASE, session });
      onSettled();
    } catch (e) {
      setError(describeIgniteFailure(e));
    } finally {
      setBusy(false);
    }
  }, [session, onSettled]);

  const reset = useCallback(() => { setError(null); setResult(null); pendingKey.current = null; }, []);

  return { busy, error, result, place, cancel, reset };
}

function newClientOrderId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return `thanos-${c.randomUUID()}`;
  return `thanos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ───────────────────────────── wording ───────────────────────────── */

/** One sentence for any failure these calls can produce. */
export function describeIgniteFailure(e: unknown): string {
  if (e instanceof IgniteUnavailable) {
    switch (e.code) {
      case 'RESTRICTED_JURISDICTION': return 'Ignite is not available in this location.';
      case 'RATE_LIMITED':
        return e.retryAfterSeconds ? `Ignite is busy — try again in ${e.retryAfterSeconds}s.` : 'Ignite is busy — try again shortly.';
      case 'TIMEOUT': return 'Ignite did not answer in time.';
      default: return 'Could not reach Ignite.';
    }
  }
  const named = describeTradingError(e);
  if (named) return named;
  if (e instanceof Error && e.name === 'SwapResponseInvalid') return 'Ignite sent an answer we could not read.';
  if (e instanceof Error && e.message) return e.message;
  return 'Something went wrong talking to Ignite.';
}

/** The market Ignite lists for a ticker the price side showed. */
export function marketFor(markets: readonly IgniteMarket[], tickerId: string | undefined): IgniteMarket | null {
  if (!tickerId) return null;
  const want = tickerId.toUpperCase();
  return markets.find(m => m.symbol.toUpperCase() === want) ?? null;
}

/** A balance row for an asset, when the venue holds one. */
export function balanceFor(portfolio: IgnitePortfolio | null, asset: string): string | null {
  const row = portfolio?.balances.find(b => b.asset.toUpperCase() === asset.toUpperCase() && b.provenance !== 'unresolved');
  return row?.available ?? null;
}

/** The open orders worth showing: the ones that can still fill or be cancelled. */
const LIVE_STATUSES = new Set(['pending', 'open', 'resting', 'partially_filled', 'triggered']);
export function openOrders(orders: readonly IgniteOrder[]): readonly IgniteOrder[] {
  return orders.filter(o => LIVE_STATUSES.has(o.status));
}
