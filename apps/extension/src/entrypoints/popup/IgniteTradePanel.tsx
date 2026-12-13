/**
 * The trading half of the Swap screen: sign in to Ignite, see what the venue
 * holds for this wallet, place an order against the price shown above, and
 * cancel what is still open.
 *
 * The transport is not in the way here, unlike the web app: the popup reaches
 * api.ignite.trade from the user's own machine, and host permissions mean
 * CORS never enters into it. It still probes first, because Ignite may answer
 * 451 for the user's own location, which is an answer worth showing rather
 * than a spinner. None of this has been through a real sign-in at the live
 * venue yet.
 */
import React, { useMemo, useState } from 'react';
import {
  spendableLaxBalance, unspendableLaxBalances,
  type IgniteMarket, type IgniteRoute, type BookQuote,
} from '@thanos/sdk-core';
import { forDisplay } from '../../lib/ignite-prices';
import {
  balanceFor, igniteSignerAddress, openOrders,
  useIgniteAccount, useIgnitePlacement, useIgniteSession, useIgniteSignIn,
} from '../../lib/ignite-trading';

const CARD: React.CSSProperties = {
  marginTop: 16, padding: '12px 14px', borderRadius: 10,
  background: 'var(--bg-elevated)', border: '1px solid var(--border-default)',
  fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.45,
};

function Line({ label, children, tone }: { label: string; children: React.ReactNode; tone?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 6, fontSize: 14 }}>
      <span>{label}</span>
      <span style={{ fontWeight: 700, color: tone ?? 'var(--text-primary)', textAlign: 'right' }}>{children}</span>
    </div>
  );
}

export function IgniteTradePanel({ route, quote, amount, markets }: {
  route: IgniteRoute | null;
  quote: BookQuote | null;
  amount: string;
  markets: readonly IgniteMarket[];
}) {
  const session = useIgniteSession();
  const wallet = useIgniteWalletAddress();
  const { busy: signingIn, error: signInError, signIn, signOut } = useIgniteSignIn(wallet);
  const { portfolio, orders, error: accountError, refresh } = useIgniteAccount(session);
  const { busy, error: placeError, result, place, cancel, reset } = useIgnitePlacement(session, refresh);
  const [confirming, setConfirming] = useState(false);

  const market = useMemo(
    () => markets.find(m => m.symbol.toUpperCase() === (route?.tickerId ?? '').toUpperCase()) ?? null,
    [markets, route],
  );
  const [baseSym, quoteSym] = (route?.tickerId ?? '_').split('_');
  const live = openOrders(orders);

  if (!session) {
    return (
      <div style={CARD}>
        <strong style={{ color: 'var(--text-primary)' }}>Trading on Ignite</strong>
        <div style={{ marginTop: 4 }}>
          You’ll sign a message saying <strong style={{ color: 'var(--text-primary)' }}>“ignite.trade
          wants you to sign in”</strong> — their site name, which they require. A message, not a
          transaction: nothing moves.
        </div>
        <button
          type="button"
          className="btn-primary"
          style={{ marginTop: 10, width: '100%' }}
          disabled={signingIn || !wallet}
          onClick={() => { void signIn(); }}
        >
          {signingIn ? 'Check your wallet…' : 'Sign in to Ignite'}
        </button>
        {signInError && <div style={{ marginTop: 8, color: 'var(--red, #f87171)' }}>{signInError}</div>}
      </div>
    );
  }

  const spendAsset = route?.from ?? '';
  const held = balanceFor(portfolio, spendAsset);
  const laxSpendable = spendableLaxBalance(portfolio, market);
  const laxStranded = unspendableLaxBalances(portfolio, market);
  const laxIsTheSpend = spendAsset.toUpperCase() === 'LAX';

  /** A market order for exactly what the price above was quoted for: a buy
   *  spends the quote asset, a sell gives up base units. */
  const draft = route && amount.trim() && Number(amount) > 0
    ? route.side === 'buy'
      ? { market: route.tickerId, side: 'buy' as const, type: 'market' as const, quoteAmount: amount.trim(), timeInForce: 'IOC' as const }
      : { market: route.tickerId, side: 'sell' as const, type: 'market' as const, size: amount.trim(), timeInForce: 'IOC' as const }
    : null;

  return (
    <div style={CARD}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong style={{ color: 'var(--text-primary)' }}>Your Ignite account</strong>
        <button type="button" onClick={signOut} style={{
          background: 'none', border: 'none', color: 'var(--text-muted)',
          cursor: 'pointer', fontSize: 13, textDecoration: 'underline', padding: 0,
        }}>Sign out</button>
      </div>

      <div style={{ marginTop: 8 }}>
        <Line label={`${spendAsset || 'Balance'} available`}>
          {held ? forDisplay(held) : '—'}
        </Line>
        {baseSym && quoteSym && (
          <Line label="Fees" tone="var(--text-secondary)">
            {market ? `${market.takerFeeBps / 100}% taker` : '—'}
          </Line>
        )}
        {/* Ignite's own 24h figure, from /v1/markets. Null where it has no
            24h reference price (their note, 2026-12-11), and then this row
            stays away rather than printing a 0% that reads as "flat". */}
        {market?.change24h != null && (
          <Line label="24h" tone={market.change24h >= 0 ? 'var(--green, #10b981)' : 'var(--red, #f87171)'}>
            {`${market.change24h >= 0 ? '+' : ''}${market.change24h.toFixed(2)}%`}
          </Line>
        )}
      </div>

      {/* A market Ignite has paused takes no orders. Said here, before the
          amount is typed, rather than as a refusal afterwards — USDT is
          paused today (their note, 2026-12-11). */}
      {market && (market.status !== 'active' || !market.tradingEnabled) && (
        <div style={{ marginTop: 8, fontSize: 14, color: 'var(--amber, #fbbf24)', lineHeight: 1.5 }}>
          {`Ignite has ${market.status === 'delisted' ? 'delisted' : 'paused'} ${market.symbol}. No orders can be placed on it right now.`}
        </div>
      )}

      {/* The LAX rule, stated before the order rather than after a 400:
          Ignite only spends LAX it can trace to this market's own contract. */}
      {laxIsTheSpend && (
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.5 }}>
          {laxSpendable ? (
            <span style={{ color: 'var(--text-secondary)' }}>
              {forDisplay(laxSpendable.available)} LAX traceable to this market’s contract — tradable.
            </span>
          ) : (
            <span style={{ color: 'var(--amber, #fbbf24)' }}>
              Ignite holds no LAX traceable to this market’s contract, so it will refuse to
              trade{laxStranded.length ? ' the LAX it does hold' : ''}.
            </span>
          )}
        </div>
      )}

      {accountError && <div style={{ marginTop: 8, color: 'var(--red, #f87171)' }}>{accountError}</div>}

      {/* Placing. The confirm step exists because this spends a real balance
          at a venue that holds it; the price can move between the quote and
          the fill, and a market order takes whatever is there. */}
      {draft && (
        confirming ? (
          <div style={{ marginTop: 10 }}>
            <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              {route?.side === 'buy'
                ? `Spend ${forDisplay(amount)} ${quoteSym} on ${baseSym}`
                : `Sell ${forDisplay(amount)} ${baseSym} for ${quoteSym}`}
            </div>
            <div style={{ marginTop: 4 }}>
              {quote
                ? `About ${forDisplay(quote.receive)} ${route?.to} at current prices. A market order takes what’s there when it lands.`
                : 'No live price for this amount.'}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn-primary"
                style={{ flex: 1 }}
                disabled={busy}
                onClick={() => { void place(draft, market); setConfirming(false); }}
              >
                {busy ? 'Placing…' : 'Confirm order'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1 }}
                disabled={busy}
                onClick={() => setConfirming(false)}
              >Back</button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="btn-primary"
            style={{ marginTop: 10, width: '100%' }}
            disabled={busy || !market}
            onClick={() => { reset(); setConfirming(true); }}
          >
            {market ? `Place ${route?.side === 'buy' ? 'buy' : 'sell'} order` : 'Ignite does not list this market'}
          </button>
        )
      )}

      {placeError && <div style={{ marginTop: 8, color: 'var(--red, #f87171)' }}>{placeError}</div>}

      {result && (
        <div style={{ marginTop: 8, color: result.accepted ? 'var(--green, #10b981)' : 'var(--amber, #fbbf24)' }}>
          {result.accepted
            ? `Order ${result.status.replace(/_/g, ' ')} — ${forDisplay(result.filledSize)} ${baseSym} filled.`
            : 'Ignite did not accept that order.'}
        </div>
      )}

      {live.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <strong style={{ color: 'var(--text-primary)', fontSize: 13 }}>Open orders</strong>
          {live.map(o => (
            <div key={o.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginTop: 6, fontSize: 13 }}>
              <span>
                {o.side} {forDisplay(o.size)} {o.market}
                {o.price ? ` @ ${forDisplay(o.price)}` : ''}
              </span>
              <button
                type="button"
                onClick={() => { void cancel(o.id); }}
                disabled={busy}
                style={{
                  background: 'none', border: 'none', color: 'var(--red, #f87171)',
                  cursor: 'pointer', fontSize: 13, textDecoration: 'underline', padding: 0,
                }}
              >Cancel</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The wallet's EVM address, or null while it is locked. */
function useIgniteWalletAddress(): string | null {
  const [address, setAddress] = useState<string | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    void igniteSignerAddress()
      .then(a => { if (!cancelled) setAddress(a); })
      .catch(() => { /* locked, or no signer bridge in this context */ });
    return () => { cancelled = true; };
  }, []);
  return address;
}
