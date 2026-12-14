/**
 * Signing in to Ignite and trading, from the phone.
 *
 * These calls go straight to api.ignite.trade. That is not a shortcut: Ignite
 * decides what a caller may do from the caller's IP, and this app runs on the
 * user's own phone, so the check reads the user. (The web app may only proxy
 * Ignite's public price routes for the same reason — a trade routed through
 * thanos.fi would answer that question with our server's jurisdiction
 * instead.)
 *
 * api.ignite.trade sends no CORS headers of its own, which stops a web page
 * dead and needs a header shim in the desktop build; React Native's fetch is
 * not a browser's, so there is nothing to arrange here at all.
 *
 * The session token lives in memory only. It is a bearer for a custodial
 * account, and AsyncStorage would outlive the unlocked wallet.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { IgniteUnavailable } from './swaps/ignite-market-data';
import {
  IgniteTradingError,
  cancelIgniteOrder,
  describeTradingError,
  fetchIgniteMarkets,
  fetchIgniteOrders,
  fetchIgnitePortfolio,
  classifyReachFailure,
  isSessionLive,
  placeIgniteOrder,
  signInToIgnite,
  type IgniteMarket,
  type IgniteReachVerdict,
  type IgniteOrder,
  type IgniteOrderResult,
  type IgnitePortfolio,
  type IgniteSession,
  type OrderDraft,
} from './swaps/ignite-trading';
import { getActiveAccountIndex } from './accounts';
import { deriveAddress, hasSeed, signPersonalMessage } from './signer';

/** Ignite's own host, reached directly from the phone. */
const TRADING_BASE = 'https://api.ignite.trade';

/** HD path for the active EVM account — matches lib/signer.ts's default. */
function activeHdPath(): string {
  return `m/44'/60'/0'/0/${getActiveAccountIndex()}`;
}

/** The unlocked wallet's EVM address, or null while it is locked. */
export function igniteSignerAddress(): string | null {
  if (!hasSeed()) return null;
  try { return deriveAddress(activeHdPath()); } catch { return null; }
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

/**
 * What this client knows about reaching Ignite, plus the state it is in
 * before it knows. The verdicts themselves are sdk-core's, so every client
 * draws the same distinctions — above all between a region block and a
 * reply the caller was not allowed to read.
 */
export type IgniteReach = IgniteReachVerdict | 'probing';

export interface ReachState {
  readonly reach: IgniteReach;
  readonly markets: readonly IgniteMarket[];
  /** The venue's own reason, where it gave one worth showing. */
  readonly message: string | null;
}

/**
 * Whether this machine can talk to the trading API at all.
 *
 * A single unauthenticated GET is enough: a 401 still proves the request
 * left and came back, which is the thing in doubt. A 429 is honoured rather
 * than hammered — the probe waits out Retry-After before trying again.
 */
export function useIgniteReach(enabled: boolean): ReachState {
  const [state, setState] = useState<ReachState>({
    reach: enabled ? 'probing' : 'offline', markets: [], message: null,
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    void fetchIgniteMarkets({ apiBase: TRADING_BASE, timeoutMs: 8000 })
      .then(markets => { if (!cancelled) setState({ reach: 'ok', markets, message: null }); })
      .then(undefined, (e: unknown) => {
        if (cancelled) return;
        const message = describeIgniteFailure(e);
        /* A rate limit or a restart: both say "wait", and Ignite's own
           Retry-After says how long — 1 second on the proxy's burst 429, 5
           on a restart (their note, 2026-12-11). Reported as `busy` so the
           screen says so rather than claiming trading is closed, then tried
           again once. Capped so a silly Retry-After cannot park the screen. */
        if (e instanceof IgniteUnavailable && (e.code === 'RATE_LIMITED' || e.code === 'RESTARTING')) {
          setState({ reach: 'busy', markets: [], message });
          const wait = Math.min(Math.max(e.retryAfterSeconds ?? 5, 1), 120);
          timer = setTimeout(() => { if (!cancelled) setAttempt(n => n + 1); }, wait * 1000);
          return;
        }
        // There is no browser here to be blocked by CORS, so a failed read
        // means nothing answered.
        const reach = classifyReachFailure(e, false);
        setState({ reach, markets: [], message: reach === 'offline' ? null : message });
      });

    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [enabled, attempt]);

  return state;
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
/**
 * Which addresses have signed in to Ignite before, so the next session can
 * be taken out without asking again.
 *
 * What is remembered is CONSENT, not the bearer: a list of addresses, which
 * is not a credential and grants nothing on its own. The token itself is
 * never persisted — it authorises a custodial account. Signing out forgets
 * the address, so the next sign-in is asked for again.
 *
 * This is what stops the venue asking for a signature every time the app is
 * reopened. The SIWE message is a message, not a transaction: re-signing it
 * moves nothing and commits nothing.
 *
 * AsyncStorage is async, so the list is cached in memory and hydrated once
 * at module load — the render path needs the answer synchronously, the same
 * pattern lib/accounts.ts uses.
 */
const CONSENT_KEY = 'thanos.ignite.signedIn.v1';

let consented: string[] = [];
void AsyncStorage.getItem(CONSENT_KEY)
  .then((raw: string | null) => {
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list)) consented = list.filter((a): a is string => typeof a === 'string');
  })
  .catch(() => { /* first run, or unreadable: the user is asked again, which is safe */ });

/** Has this address signed in to Ignite before on this device? */
export function hasIgniteConsent(address: string | null | undefined): boolean {
  if (!address) return false;
  return consented.includes(address.toLowerCase());
}

function rememberIgniteConsent(address: string): void {
  consented = [...new Set([...consented, address.toLowerCase()])];
  void AsyncStorage.setItem(CONSENT_KEY, JSON.stringify(consented)).catch(() => {});
}

function forgetIgniteConsent(address: string | null | undefined): void {
  consented = address ? consented.filter((a) => a !== address.toLowerCase()) : [];
  void AsyncStorage.setItem(CONSENT_KEY, JSON.stringify(consented)).catch(() => {});
}

export function useIgniteSignIn(evmAddress: string | null | undefined): SignInState {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = useIgniteSession();
  /** One silent attempt per address per mount: a venue that refuses must not
   *  be asked again on every render. */
  const tried = useRef<string | null>(null);

  const establish = useCallback(async (address: string) => {
    const next = await signInToIgnite({
      // The domain and URI come from sdk-core: Ignite's verifier only
      // accepts its own host on line 1, and naming the wallet there is
      // what domain_mismatch means.
      address,
      chainId: SIWE_CHAIN_ID,
      // ethers signs a string's UTF-8 bytes, which is exactly what
      // EIP-4361 asks for.
      signMessage: async (message) => signPersonalMessage(activeHdPath(), message),
    }, { apiBase: TRADING_BASE });
    setIgniteSession(next);
    rememberIgniteConsent(address);
  }, []);

  const signIn = useCallback(async () => {
    if (!evmAddress) { setError('Unlock the wallet first.'); return; }
    setBusy(true);
    setError(null);
    try {
      await establish(evmAddress);
    } catch (e) {
      setError(describeIgniteFailure(e));
    } finally {
      setBusy(false);
    }
  }, [evmAddress, establish]);

  /* Take the session out again, without asking, for an address that has
     already agreed to this once. The token is never persisted by design, so
     it is gone after every cold start — and re-asking for a signature each
     time is the thing being fixed here. Nothing is signed for an address
     that has not signed in before: the button is still how the first one
     happens. */
  useEffect(() => {
    if (!evmAddress || session || busy) return;
    if (!hasIgniteConsent(evmAddress)) return;
    if (tried.current === evmAddress) return;
    tried.current = evmAddress;

    let cancelled = false;
    setBusy(true);
    void establish(evmAddress)
      .catch((e) => {
        // A silent attempt that fails is not an error the user asked to see.
        // Consent is dropped only when the venue rejects the identity itself,
        // so a restart or a flaky network does not make them agree again.
        if (!cancelled && e instanceof IgniteTradingError) forgetIgniteConsent(evmAddress);
      })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [evmAddress, session, busy, establish]);

  const signOut = useCallback(() => {
    // Forgetting consent is the point of signing out: without it the next
    // render would silently sign straight back in.
    forgetIgniteConsent(evmAddress);
    tried.current = evmAddress ?? null;
    clearIgniteSession();
  }, [evmAddress]);

  return { busy, error, signIn, signOut };
}

/* ───────────────────────────── account ───────────────────────────── */

export interface PortfolioState {
  readonly loading: boolean;
  readonly portfolio: IgnitePortfolio | null;
  readonly orders: readonly IgniteOrder[];
  readonly error: string | null;
  readonly refresh: () => void;
}

/** How long to wait before re-reading the order list after a failure
 *  that named no wait of its own, and how many times to try. */
const ORDERS_RETRY_SECONDS = 15;
const ORDERS_RETRIES = 4;

/** Balances and open orders for the signed-in wallet. */
export function useIgniteAccount(session: IgniteSession | null): PortfolioState {
  const [portfolio, setPortfolio] = useState<IgnitePortfolio | null>(null);
  const [orders, setOrders] = useState<readonly IgniteOrder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const ordersRetries = useRef(0);
  const refresh = useCallback(() => { ordersRetries.current = 0; setNonce(n => n + 1); }, []);

  useEffect(() => {
    if (!session) { setPortfolio(null); setOrders([]); setError(null); return; }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    const options = { apiBase: TRADING_BASE, session };

    /* The order list is read on its own so that its failure is seen. It
       used to be folded into an empty list, which after placing an order
       showed "no open orders" for an order that exists and cannot then be
       cancelled from here. GET /v1/orders is also the route Ignite's proxy
       rate-limits on bursts (their note, 2026-12-10), so a failure keeps
       the list already on screen, says it is out of date, and asks again
       after the wait Ignite named, or a short default. */
    const orders = fetchIgniteOrders(options).then(
      (o) => ({ ok: true as const, orders: o }),
      (e: unknown) => ({ ok: false as const, error: e }),
    );

    void Promise.all([fetchIgnitePortfolio(session.address, options), orders])
      .then(([p, o]) => {
        if (cancelled) return;
        setPortfolio(p);
        if (o.ok) {
          ordersRetries.current = 0;
          setOrders(o.orders);
          setError(null);
          return;
        }
        if (o.error instanceof IgniteTradingError && o.error.status === 401) { clearIgniteSession(); return; }
        const retryAfter = o.error instanceof IgniteUnavailable ? o.error.retryAfterSeconds : undefined;
        const willRetry = ordersRetries.current < ORDERS_RETRIES;
        setError(`Open orders may be out of date — ${describeIgniteFailure(o.error)}${willRetry ? ' Checking again shortly.' : ''}`);
        if (willRetry) {
          ordersRetries.current += 1;
          const wait = Math.min(Math.max(retryAfter ?? ORDERS_RETRY_SECONDS, 1), 120);
          timer = setTimeout(() => { if (!cancelled) setNonce(n => n + 1); }, wait * 1000);
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof IgniteTradingError && e.status === 401) clearIgniteSession();
        setError(describeIgniteFailure(e));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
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
