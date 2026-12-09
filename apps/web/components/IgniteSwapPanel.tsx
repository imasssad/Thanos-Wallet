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
import {
  findRoute, forDisplay, useIgnitePairs, useIgniteQuote, type IgniteRoute,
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
  }, [routes]); // eslint-disable-line react-hooks/exhaustive-deps

  const route: IgniteRoute | null = useMemo(() => findRoute(routes, from, to), [routes, from, to]);
  const { loading, quote, error } = useIgniteQuote(route, amount, true);
  /** The market's own base and quote, for any line that quotes a price in
   *  the book's terms rather than the user's direction. */
  const [baseSym, quoteSym] = (route?.tickerId ?? '_').split('_');

  /** The assets this `from` can actually be traded into. Offering a `to`
   *  with no market would only produce an error the user cannot fix. */
  const toOptions = useMemo(() => {
    const list = routes.filter(r => r.from.toUpperCase() === from.toUpperCase()).map(r => r.to);
    return [...new Set(list)].sort((a, b) => a.localeCompare(b));
  }, [routes, from]);

  useEffect(() => {
    if (toOptions.length && !toOptions.some(s => s.toUpperCase() === to.toUpperCase())) setTo(toOptions[0]);
  }, [toOptions]); // eslint-disable-line react-hooks/exhaustive-deps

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
              This book is thin: only {forDisplay(quote.spend)} {from} of your amount would fill at these prices.
            </div>
          )}
        </div>
      )}

      {/* Custody. Thanos is a self-custody wallet; Ignite is not a swap
          contract but an exchange that holds funds while they trade. The
          user is told before, not after. */}
      <div style={{
        marginTop: 16, padding: '10px 12px', borderRadius: 10,
        background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
        fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5,
      }}>
        <strong style={{ color: 'var(--text-primary)' }}>Prices are live from Ignite. Trading isn’t open in the wallet yet.</strong>
        <div style={{ marginTop: 4 }}>
          Ignite is an order book that holds funds while they trade: swapping there means depositing
          into Ignite’s custody first, and withdrawing afterwards. That step is being built.
        </div>
      </div>
    </>
  );
}
