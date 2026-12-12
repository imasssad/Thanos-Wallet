'use client';
/**
 * The Swap screen's live half: real Ignite prices, walked out of the order
 * book, for a pair the user picks.
 *
 * What this screen deliberately does NOT do yet is place the order. Ignite is
 * a custodial venue — funds have to be deposited into an Ignite vault before
 * anything can trade — and sign-in, deposits and withdrawals are the next
 * step. Showing a live price while saying plainly that trading is not open
 * yet is honest; a Swap button that cannot swap would not be.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { TokenIcon } from './TokenIcon';
import { IgniteTradePanel } from './IgniteTradePanel';
import { IgniteDepositPanel } from './IgniteDepositPanel';
import { useIgniteReach } from '../lib/ignite-trading';
import {
  findRoute, forDisplay, routeTargets, useIgnitePairs, useIgniteQuote, type IgniteRoute,
} from '../lib/ignite-prices';

/** Opening pair: buying LAX with USDC is the side of LAX_USDC that has
 *  depth. Falls back to the first route Ignite lists. */
const PREFERRED_FROM = 'USDC';
const PREFERRED_TO = 'LAX';

function Row({ label, children, muted }: { label: string; children: React.ReactNode; muted?: boolean }) {
  return (
    <div className="fee-row" style={muted ? { color: 'var(--text-muted)' } : undefined}>
      <span>{label}</span>
      <span style={{ fontWeight: 600 }}>{children}</span>
    </div>
  );
}

function Select({ value, onChange, options, ariaLabel }: {
  value: string; onChange: (v: string) => void; options: readonly string[]; ariaLabel: string;
}) {
  return (
    <select
      className="field-input"
      aria-label={ariaLabel}
      value={value}
      onChange={e => onChange(e.target.value)}
      style={{ width: '100%', fontWeight: 700 }}
    >
      {options.map(s => <option key={s} value={s}>{s}</option>)}
    </select>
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
  /** Whether this browser can reach Ignite's trading API at all. The price
   *  side goes through our proxy; trading cannot (see lib/ignite-trading). */
  const { reach, markets, message: reachMessage, originAllowed } = useIgniteReach(true);
  const { loading, quote, error } = useIgniteQuote(route, amount, true);
  /** The market's own base and quote, for any line that quotes a price in
   *  the book's terms rather than the user's direction. */
  const [baseSym, quoteSym] = (route?.tickerId ?? '_').split('_');

  /** The assets this `from` can actually be traded into. */
  const toOptions = useMemo(() => routeTargets(routes, from), [routes, from]);

  useEffect(() => {
    if (toOptions.length && !toOptions.some(s => s.toUpperCase() === to.toUpperCase())) setTo(toOptions[0]);
  }, [toOptions]);

  if (pairsLoading) {
    return <div style={{ padding: '18px 4px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>Loading Ignite markets…</div>;
  }
  if (pairsError || !routes.length) {
    return (
      <div style={{ padding: '18px 4px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.5 }}>
        <div style={{ fontWeight: 700, color: 'var(--text-primary)', marginBottom: 4 }}>Prices unavailable</div>
        {pairsError ?? 'Ignite listed no markets.'}
      </div>
    );
  }

  return (
    <>
      <label className="field-label">From</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: '0 0 130px', display: 'flex', alignItems: 'center', gap: 6 }}>
          <TokenIcon sym={from} size={20}/>
          <Select value={from} onChange={setFrom} options={symbols} ariaLabel="Swap from"/>
        </div>
        <input
          className="field-input"
          value={amount}
          onChange={e => setAmount(e.target.value)}
          type="number"
          inputMode="decimal"
          min="0"
          placeholder="0.00"
          aria-label={`Amount of ${from}`}
          style={{ flex: 1 }}
        />
      </div>

      <div style={{ textAlign: 'center', margin: '10px 0' }}>
        <button
          className="swap-btn"
          type="button"
          aria-label="Swap direction"
          onClick={() => { setFrom(to); setTo(from); }}
        >⇅</button>
      </div>

      <label className="field-label">To</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: '0 0 130px', display: 'flex', alignItems: 'center', gap: 6 }}>
          <TokenIcon sym={to} size={20}/>
          <Select value={to} onChange={setTo} options={toOptions} ariaLabel="Swap to"/>
        </div>
        <div
          className="field-input"
          title={quote?.receive}
          style={{ flex: 1, display: 'flex', alignItems: 'center', color: 'var(--text-primary)', fontWeight: 700, fontSize: 18 }}
        >
          {loading ? '…' : quote ? forDisplay(quote.receive) : '—'}
        </div>
      </div>

      {/* One entry is normal rather than broken: most of Ignite's book is
          paired against LAX, so plenty of assets have exactly one market. */}
      {toOptions.length === 1 && (
        <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}>
          Ignite’s only {from} market.
        </div>
      )}

      {error && (
        <div style={{ marginTop: 12, fontSize: 12, color: 'var(--red, #f87171)', lineHeight: 1.5 }}>{error}</div>
      )}

      {quote && (
        <div style={{ marginTop: 14 }}>
          {/* unitRate, not price: `price` is the market's quote-per-base,
              which reads backwards on a buy. */}
          <Row label="Rate">1 {from} ≈ {forDisplay(quote.unitRate)} {to}</Row>
          {/* The worst level the trade would touch: the cap a capped order
              has to allow, which is how Ignite says to bound a price. Named
              in the market's own terms, so it cannot be read upside down. */}
          <Row label="Worst price" muted>
            {forDisplay(quote.worstPrice)} {quoteSym} per {baseSym}
          </Row>
          <Row label="Book levels used" muted>{quote.levels}</Row>
          {!quote.complete && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--amber, #fbbf24)', lineHeight: 1.5 }}>
              Thin book — only {forDisplay(quote.spend)} {from} would fill at these prices.
            </div>
          )}
        </div>
      )}

      {/* Custody and trading. Ignite is not a swap contract but an exchange
          that holds funds while they trade, so the user is told before, not
          after — and the trading panel appears only where the browser can
          actually reach the trading API. */}
      {reach === 'ok' ? (
        <IgniteTradePanel route={route} quote={quote} amount={amount} markets={markets}/>
      ) : (
        <div style={{
          marginTop: 16, padding: '10px 12px', borderRadius: 10,
          background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
          fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5,
        }}>
          <strong style={{ color: 'var(--text-primary)' }}>{
            reach === 'restricted' ? 'Prices are live from Ignite. Trading isn’t available in your region.'
              : reach === 'offline' ? 'Prices are live from Ignite. The wallet can’t reach its trading API.'
              /* Ignite asked us to wait and said how long. Not the same as
                 "not accepting orders": a second later it is fine. */
              : reach === 'busy' ? 'Prices are live from Ignite. Its trading API is busy — trying again.'
              : reach === 'down' ? 'Prices are live from Ignite. Its trading API isn’t accepting orders right now.'
              : reach === 'probing' ? 'Prices are live from Ignite.'
              /* What is left is a reply the browser would not show us. On
                 thanos.fi that is a passing fault; anywhere else it is the
                 CORS wall, and the old sentence is still exactly true. */
              : originAllowed ? 'Prices are live from Ignite. Its trading API didn’t answer readably.'
              : 'Prices are live from Ignite. Trading isn’t open in this browser yet.'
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
                  : reach === 'probing'
                    ? 'Checking whether Ignite accepts trades from this browser…'
                    : originAllowed
                      ? 'Usually a rate limit or a restart on Ignite’s side. Checking again shortly.'
                      : 'Ignite accepts browser trading only from thanos.fi, so the wallet can’t sign in from this address — or tell whether your region would be allowed.'}
          </div>
          <div style={{ marginTop: 4 }}>
            Ignite holds funds while they trade — deposit into its custody first.
          </div>
        </div>
      )}

      {/* Deposits need no sign-in and no trading API: Ignite takes them as
          plain on-chain transfers to an escrow address it publishes. So this
          works even where the trading half does not. */}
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
    </>
  );
}
