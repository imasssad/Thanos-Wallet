'use client';
/**
 * Signing in to Ignite and trading from the browser.
 *
 * These calls go STRAIGHT to api.ignite.trade — never through the `/ignite`
 * rewrite the price side uses. Ignite decides what a caller may do from the
 * caller's IP, so routing a trade through thanos.fi would answer that
 * question with our server's jurisdiction instead of the user's. The price
 * routes are public and anonymous, which is why they may be proxied and
 * these may not.
 *
 * The consequence is that trading needs Ignite to allow this origin in CORS.
 * Since 2026-12-10 it does, for https://thanos.fi and
 * https://devapp.thanos.fi (`IGNITE_BROWSER_ORIGINS` in sdk-core), with
 * every reply carrying the headers — so on those origins a 451 is now
 * readable as a 451, and the wallet can finally tell "not in your region"
 * from "not reachable". Anywhere else (localhost, a preview deployment) the
 * browser still cannot read the trading API, and `useIgniteReach` reports
 * that honestly rather than leaving a button that fails when pressed. The
 * desktop build and the extension have no such limit.
 *
 * Ignite named two replies that still arrive without CORS headers: the 429
 * its proxy sends on bursts of GET /v1/orders, and the brief 503 while the
 * API restarts (which until their next update can also surface as a 502).
 * To this page all of those look like a dead network. On an allowed origin,
 * then, an unreadable reply means "wait and try again", and the hooks below
 * do that a bounded number of times instead of declaring the browser shut
 * out. Once that update is live those replies carry their headers and
 * Retry-After, and they are handled as `busy` with the venue's own wait
 * rather than guessed at.
 *
 * The limit on GET /v1/orders is 5 requests per second per IP with a burst
 * of 20, shared by everyone behind that IP (their note, 2026-12-11). This
 * wallet reads it once after sign-in and once after each place or cancel,
 * so it is far under — but that is why a failed read backs off rather than
 * retrying immediately.
 *
 * The session token lives in memory only: it is a bearer for a custodial
 * account, and localStorage would leave it behind for the next person at
 * this browser.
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
  classifyReachFailure,
  igniteAllowsBrowserOrigin,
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
} from '@thanos/sdk-core';
import { signerSignMessage } from './signer-client';

/** Ignite's own host. Not the proxy — see the note above. */
const TRADING_BASE = 'https://api.ignite.trade';

/** The chain id put in the SIWE message. Lithosphere mainnet, the wallet's
 *  home chain; Ignite verifies the domain and the address, not this. */
const SIWE_CHAIN_ID = 9005;

/**
 * Whether Ignite answers CORS for the page this is running on.
 *
 * Decides what an unreadable reply means: on an allowed origin it is one of
 * the two header-less replies Ignite told us about (a rate-limit burst or a
 * restart) and worth retrying; anywhere else it is the CORS wall itself and
 * retrying cannot help.
 */
export function igniteBrowserOriginAllowed(): boolean {
  return typeof window !== 'undefined' && igniteAllowsBrowserOrigin(window.location.origin);
}

/** How long to wait before re-asking after an unreadable reply, and how
 *  many times. A restart is short and a rate-limit burst clears in seconds;
 *  beyond this the screen says so and stops asking. */
const UNREADABLE_RETRY_MS = 15_000;
const UNREADABLE_RETRIES = 4;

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
  /** Whether Ignite answers CORS for this page's origin. With `reach` of
   *  `cors` this tells a passing fault (true) from the wall (false). */
  readonly originAllowed: boolean;
}

/**
 * Did ANYTHING answer at that URL?
 *
 * A no-cors request resolves opaquely as long as the response came back, so
 * a success here after a failed read means the browser refused to show us a
 * reply that exists — a CORS wall, not a dead network. It deliberately
 * cannot tell us the status: an opaque 451 and an opaque 200 look the same,
 * which is exactly why this only separates "unreadable" from "unreachable".
 */
async function anythingAnswered(url: string): Promise<boolean> {
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this machine can talk to the trading API at all.
 *
 * A single unauthenticated GET is enough: a 401 still proves the request
 * left and came back, which is the thing in doubt. A 429 is honoured rather
 * than hammered — the probe waits out Retry-After before trying again.
 */
export function useIgniteReach(enabled: boolean): ReachState {
  const originAllowed = igniteBrowserOriginAllowed();
  const [state, setState] = useState<ReachState>({
    reach: enabled ? 'probing' : 'offline', markets: [], message: null, originAllowed,
  });
  const [attempt, setAttempt] = useState(0);
  /** Re-probes spent on unreadable replies, so a venue that stays silent
   *  is not asked forever. */
  const unreadableRetries = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    void fetchIgniteMarkets({ apiBase: TRADING_BASE, timeoutMs: 8000 })
      .then(markets => {
        if (cancelled) return;
        unreadableRetries.current = 0;
        setState({ reach: 'ok', markets, message: null, originAllowed });
      })
      .then(undefined, async (e: unknown) => {
        if (cancelled) return;
        const message = describeIgniteFailure(e);
        /* A rate limit or a restart: both say "wait", and Ignite's own
           Retry-After says how long — 1 second on the proxy's burst 429, 5
           on a restart (their note, 2026-12-11). Reported as `busy` so the
           screen says so rather than claiming trading is closed, then tried
           again once. Capped so a silly Retry-After cannot park the screen. */
        if (e instanceof IgniteUnavailable && (e.code === 'RATE_LIMITED' || e.code === 'RESTARTING')) {
          setState({ reach: 'busy', markets: [], message, originAllowed });
          const wait = Math.min(Math.max(e.retryAfterSeconds ?? 5, 1), 120);
          timer = setTimeout(() => { if (!cancelled) setAttempt(n => n + 1); }, wait * 1000);
          return;
        }
        // Only a browser can ask the second question, and only when the
        // first failure was a dead read rather than a refusal.
        const unreadable = e instanceof IgniteUnavailable && (e.code === 'NETWORK' || e.code === 'TIMEOUT');
        const answered = unreadable ? await anythingAnswered(`${TRADING_BASE}/v1/markets`) : false;
        if (cancelled) return;
        const reach = classifyReachFailure(e, answered);
        setState({ reach, markets: [], message: reach === 'cors' || reach === 'offline' ? null : message, originAllowed });
        /* Something answered and the browser would not show it. On an
           origin Ignite allows, that is one of the two header-less replies
           it told us about — a rate-limit burst or a restart — and both
           pass, so ask again. On any other origin it is the CORS wall and
           asking again changes nothing. */
        if (reach === 'cors' && originAllowed && unreadableRetries.current < UNREADABLE_RETRIES) {
          unreadableRetries.current += 1;
          timer = setTimeout(() => { if (!cancelled) setAttempt(n => n + 1); }, UNREADABLE_RETRY_MS);
        }
      });

    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [enabled, attempt]);

  return state;
}

/* ───────────────────────────── sign-in ───────────────────────────── */

/**
 * Which addresses have signed in to Ignite before, so the next session can
 * be taken out without asking again.
 *
 * What is remembered is CONSENT, not the bearer: a list of addresses, which
 * is not a credential and grants nothing on its own. The token itself still
 * never touches disk, for the reason in the header — it authorises a
 * custodial account, and storage would leave it for the next person at this
 * browser. Signing out forgets the address, so the next sign-in is asked
 * for again.
 *
 * This is what stops the venue asking for a signature on every reload. The
 * SIWE message is a message, not a transaction: re-signing it moves nothing
 * and commits nothing, so doing it for an address that has already agreed
 * costs the user nothing and saves them a prompt each time.
 */
const CONSENT_KEY = 'thanos.ignite.signedIn.v1';

function consentedAddresses(): string[] {
  try {
    const raw = localStorage.getItem(CONSENT_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    return [];                                   // private mode, or blocked storage
  }
}

/** Has this address signed in to Ignite before on this browser? */
export function hasIgniteConsent(address: string | null | undefined): boolean {
  if (!address) return false;
  return consentedAddresses().includes(address.toLowerCase());
}

function rememberIgniteConsent(address: string): void {
  try {
    const next = [...new Set([...consentedAddresses(), address.toLowerCase()])];
    localStorage.setItem(CONSENT_KEY, JSON.stringify(next));
  } catch { /* storage unavailable: the user is asked again next time, which is safe */ }
}

function forgetIgniteConsent(address: string | null | undefined): void {
  try {
    if (!address) { localStorage.removeItem(CONSENT_KEY); return; }
    const next = consentedAddresses().filter((a) => a !== address.toLowerCase());
    localStorage.setItem(CONSENT_KEY, JSON.stringify(next));
  } catch { /* nothing to forget if nothing could be stored */ }
}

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
      signMessage: async (message) => (await signerSignMessage(message)).signature,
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
     already agreed to this once. The token is memory-only by design, so it
     is gone after every reload — and re-asking for a signature each time is
     the thing being fixed here. Nothing is signed for an address that has
     not signed in before: the button is still how the first one happens. */
  useEffect(() => {
    if (!evmAddress || session || busy) return;
    if (!hasIgniteConsent(evmAddress)) return;
    if (tried.current === evmAddress) return;
    tried.current = evmAddress;

    let cancelled = false;
    setBusy(true);
    void establish(evmAddress)
      .catch((e) => {
        // A silent attempt that fails is not an error the user asked to see:
        // the Sign in button is still there, and pressing it reports properly.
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
       rate-limits on bursts — with a 429 a browser cannot read — so a
       failure keeps the list already on screen, says it is out of date,
       and asks again after the wait Ignite named (or a short default). */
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
        const willRetry = ordersRetries.current < UNREADABLE_RETRIES;
        setError(`Open orders may be out of date — ${describeIgniteFailure(o.error)}${willRetry ? ' Checking again shortly.' : ''}`);
        if (willRetry) {
          ordersRetries.current += 1;
          const wait = Math.min(Math.max(retryAfter ?? UNREADABLE_RETRY_MS / 1000, 1), 120);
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
      /* A dead read. On an origin Ignite allows, the likeliest cause is one
         of its two header-less replies (a rate-limit burst, a restart), so
         say that rather than blame the browser. */
      default: return igniteBrowserOriginAllowed()
        ? 'Ignite didn’t answer readably — it may be limiting requests or restarting.'
        : 'Could not reach Ignite from this browser.';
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
