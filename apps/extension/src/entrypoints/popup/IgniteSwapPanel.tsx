/**
 * The Swap screen's live half: real Ignite prices, walked out of the order
 * book, for a pair the user picks.
 *
 * What this screen deliberately does NOT do yet is place the order. Ignite is
 * a custodial venue — funds have to be deposited into an Ignite vault before
 * anything can trade — and sign-in, deposits and withdrawals are the next
 * step. Showing a live price while saying plainly that trading is not open
 * yet is honest; a Swap button that cannot swap would not be.
 *
 * Mirrors apps/web and apps/desktop's panel; the arithmetic, the route list
 * and the error wording are sdk-core's, shared by all three. The popup keeps
 * its own controls — the popup's CoinSelect, which draws a token logo beside
 * each ticker where a native <select> cannot.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { CoinSelect } from './CoinSelect';
import {
  findRoute, forDisplay, routeTargets, useIgnitePairs, useIgniteQuote, type IgniteRoute,
} from '../../lib/ignite-prices';
import { IgniteTradePanel } from './IgniteTradePanel';
import { IgniteDepositPanel } from './IgniteDepositPanel';
import { useIgniteReach } from '../../lib/ignite-trading';

/** Opening pair: buying LAX with USDC is the side of LAX_USDC that has
 *  depth. Falls back to the first route Ignite lists. */
const PREFERRED_FROM = 'USDC';
const PREFERRED_TO = 'LAX';

function Row({ label, children, muted }: { label: string; children: React.ReactNode; muted?: boolean }) {
  return (
    <div style={{
      display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 6,
      fontSize: 14, color: muted ? 'var(--text-muted)' : 'var(--text-secondary)',
    }}>
      <span>{label}</span>
      <span style={{ fontWeight: 700, color: muted ? 'var(--text-secondary)' : 'var(--text-primary)', textAlign: 'right' }}>
        {children}
      </span>
    </div>
  );
}

export function IgniteSwapPanel() {
  const { loading: pairsLoading, routes, symbols, error: pairsError } = useIgnitePairs(true);
  const [showDeposit, setShowDeposit] = useState(false);
  const [from, setFrom] = useState(PREFERRED_FROM);
  const [to, setTo] = useState(PREFERRED_TO);
  const [amount, setAmount] = useState('');

  // Once the pair list lands, settle on a route that actually exists.
  useEffect(() => {
    if (!routes.length) return;
    if (findRoute(routes, from, to)) return;
    const preferred = findRoute(routes, PREFERRED_FROM, PREFERRED_TO) ?? routes[0];
    setFrom(preferred.from);
    setTo(preferred.to);
  }, [routes]);

  const route: IgniteRoute | null = useMemo(() => findRoute(routes, from, to), [routes, from, to]);
  /** Whether Ignite will deal with this machine at all — it answers that
   *  from the user's own IP, and 451 is an answer worth showing. */
  const { reach, markets, message: reachMessage } = useIgniteReach(true);
  const { loading, quote, error } = useIgniteQuote(route, amount, true);
  /** The market's own base and quote, for any line that quotes a price in
   *  the book's terms rather than the user's direction. */
  const [baseSym, quoteSym] = (route?.tickerId ?? '_').split('_');

  /** The assets this `from` can actually be traded into. Offering a `to`
   *  with no market would only produce an error the user cannot fix. */
  const toOptions = useMemo(() => routeTargets(routes, from), [routes, from]);

  useEffect(() => {
    if (toOptions.length && !toOptions.some(s => s.toUpperCase() === to.toUpperCase())) setTo(toOptions[0]);
  }, [toOptions]);

  if (pairsLoading) {
    return (
      <div className="modal-body" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 15 }}>
        Loading Ignite markets…
      </div>
    );
  }
  if (pairsError || !routes.length) {
    return (
      <div className="modal-body" style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 15, lineHeight: 1.5 }}>
        <div style={{ fontWeight: 700, color: 'var(--text-primary)', marginBottom: 4 }}>Prices unavailable</div>
        {pairsError ?? 'Ignite listed no markets.'}
      </div>
    );
  }

  return (
    <div className="modal-body">
      <label className="field-label">FROM</label>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <CoinSelect
          ariaLabel="Swap from"
          value={from}
          onChange={setFrom}
          items={symbols.map(s => ({ value: s, label: s, sym: s }))}
          style={{ flex: '0 0 124px' }}
        />
        <input
          className="field"
          type="number"
          min="0"
          inputMode="decimal"
          placeholder="0.00"
          aria-label={`Amount of ${from}`}
          value={amount}
          onChange={e => setAmount(e.target.value)}
          style={{ flex: 1 }}
        />
      </div>

      <div style={{ textAlign: 'center', margin: '8px 0' }}>
        <button
          type="button"
          aria-label="Swap direction"
          onClick={() => { setFrom(to); setTo(from); }}
          style={{
            background: 'none', border: 'none', cursor: 'pointer', padding: 2,
            color: 'var(--text-secondary)', fontSize: 16, lineHeight: 1,
          }}
        >↓</button>
      </div>

      <label className="field-label">TO</label>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <CoinSelect
          ariaLabel="Swap to"
          value={to}
          onChange={setTo}
          /* One entry is normal rather than broken: most of Ignite's book is
             paired against LAX, so plenty of assets have exactly one market.
             Saying so beats a lone row that reads like a failed load. */
          items={toOptions.map(s => ({
            value: s,
            label: s,
            sym: s,
            sub: toOptions.length === 1 ? `Ignite’s only ${from} market` : undefined,
          }))}
          style={{ flex: '0 0 124px' }}
        />
        <div
          className="field"
          title={quote?.receive}
          style={{ flex: 1, display: 'flex', alignItems: 'center', fontWeight: 700, overflow: 'hidden' }}
        >
          {loading ? '…' : quote ? forDisplay(quote.receive) : '—'}
        </div>
      </div>

      {error && (
        <div style={{ marginTop: 10, fontSize: 14, color: 'var(--red)', lineHeight: 1.45 }}>{error}</div>
      )}

      {quote && (
        <div style={{ marginTop: 10 }}>
          {/* unitRate, not price: `price` is the market's quote-per-base,
              which reads backwards on a buy. */}
          <Row label="Rate">1 {from} ≈ {forDisplay(quote.unitRate)} {to}</Row>
          {/* The worst level the trade would touch: the cap a capped order
              has to allow, which is how Ignite says to bound a price. Named
              in the market's own terms, so it cannot be read upside down. */}
          <Row label="Worst price" muted>{forDisplay(quote.worstPrice)} {quoteSym} per {baseSym}</Row>
          <Row label="Book levels used" muted>{quote.levels}</Row>
          {!quote.complete && (
            <div style={{ marginTop: 8, fontSize: 14, color: 'var(--yellow, #eab308)', lineHeight: 1.45 }}>
              Thin book — only {forDisplay(quote.spend)} {from} would fill at these prices.
            </div>
          )}
        </div>
      )}

      {/* Custody and trading. Ignite is not a swap contract but an exchange
          that holds funds while they trade, so the user is told before, not
          after. */}
      {reach === 'ok' ? (
        <IgniteTradePanel route={route} quote={quote} amount={amount} markets={markets}/>
      ) : (
        <div style={{
          marginTop: 14, padding: '10px 12px', borderRadius: 10,
          background: 'var(--bg-elevated)', border: '1px solid var(--border-default)',
          fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.45,
        }}>
          <strong style={{ color: 'var(--text-primary)' }}>{
            reach === 'restricted' ? 'Prices are live from Ignite. Trading isn’t available in your region.'
              : reach === 'offline' ? 'Prices are live from Ignite. The wallet can’t reach its trading API from this device.'
              : reach === 'cors' ? 'Prices are live from Ignite. The wallet couldn’t read its trading API’s reply.'
              /* Ignite asked us to wait and said how long. Not the same as
                 "not accepting orders": a second later it is fine. */
              : reach === 'busy' ? 'Prices are live from Ignite. Its trading API is busy — trying again.'
              : reach === 'down' ? 'Prices are live from Ignite. Its trading API isn’t accepting orders right now.'
              : 'Prices are live from Ignite.'
          }</strong>
          <div style={{ marginTop: 4 }}>
            {reach === 'restricted'
              ? 'Ignite declined this connection. Prices stay visible.'
              : reach === 'busy'
                ? (reachMessage ?? 'Ignite asked us to try again in a moment.')
              : reach === 'down'
                ? (reachMessage ?? 'Ignite answered, but not with anything tradable.')
                : reach === 'offline'
                  ? 'Nothing answered at api.ignite.trade.'
                  : reach === 'cors'
                    ? 'A reply came back unreadable — please report this.'
                    : 'Checking whether Ignite accepts trades from here…'}
          </div>
          <div style={{ marginTop: 4 }}>
            Ignite holds funds while they trade — deposit into its custody first.
          </div>
        </div>
      )}

      {/* Deposits need no sign-in and no trading API: Ignite takes them as
          plain on-chain transfers to an escrow address it publishes. */}
      <button
        type="button"
        onClick={() => setShowDeposit(v => !v)}
        aria-expanded={showDeposit}
        style={{
          marginTop: 12, background: 'none', border: 'none', padding: 0,
          color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12,
          textDecoration: 'underline',
        }}
      >{showDeposit ? 'Hide deposit details' : 'How to get funds into Ignite'}</button>
      {showDeposit && (
        <IgniteDepositPanel
          initialSymbol={route?.from}
          /* The market being traded settles on one chain, and for LAX that
             is the only chain whose deposits it will spend. */
          marketChainId={markets.find(m => m.symbol.toUpperCase() === (route?.tickerId ?? '').toUpperCase())?.chainId}
        />
      )}
    </div>
  );
}
