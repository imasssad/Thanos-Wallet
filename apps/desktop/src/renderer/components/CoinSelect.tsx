/**
 * The token icon pack and the coin picker every modal uses.
 *
 * Lifted out of main.tsx so a panel in its own file (the Ignite swap screen)
 * can use the same picker the Send and Bridge modals use, rather than a bare
 * <select>, which cannot draw a logo beside a ticker.
 */
import React, { useEffect, useRef, useState } from 'react';

/* ──────────────────────── Token icon ──────────────────────── */

/* Bundled client icon pack — public/images/tokens/, served at app root.
   Mainstream coins fall through to a CoinGecko CDN logo. Same model as
   the web TokenIcon + mobile/extension resolvers. */
export const BUNDLED_ICONS: Record<string, string> = {
  // 2026-06 client icon pack — marks pre-sized for visual parity with
  // the BTC/ETH logos; render as-is. FGPT/MUSA have their own marks now
  // (the old `furgpt` key was the FurGPT dApp mascot, not a token icon).
  litho:  './images/tokens/litho.png',
  jot:    './images/tokens/jot.png',
  lax:    './images/tokens/lax.png',
  // DGN, the second Lithic token (native-lithic.ts). The mark is the Degens
  // coin from the client's own Degens Launch artwork, confirmed by the client
  // as DGN's; the Degens Casino wordmark beside it in the dapp pack is the
  // venue's brand, not the token's, and is illegible at this size anyway.
  dgn:    './images/tokens/dgn.png',
  colle:  './images/tokens/colle.png',
  image:  './images/tokens/image.png',
  agii:   './images/tokens/agii.png',
  fgpt:   './images/tokens/fgpt.png',
  musa:   './images/tokens/musa.png',
  atua:   './images/tokens/atua.png',
  ignite: './images/tokens/ignite.png',
  quantt: './images/tokens/quantt.png',
  // Mainstream coins — bundled (clean cropped PNGs from CoinGecko, offline-safe).
  atom:   './images/tokens/atom.png',
  eth:    './images/tokens/eth.png',
  trx:    './images/tokens/trx.png',
  hype:   './images/tokens/hype.png',
  // Solana — rendered from the official solana.com/branding SVG so it
  // matches Solana Foundation brand guidelines (purple→green gradient
  // logomark) rather than the CoinGecko thumbnail.
  sol:    './images/tokens/sol.png',
  // Mainstream coins, stablecoins + L2s — now bundled locally (matches the
  // extension / web / mobile icon pack; no per-render CoinGecko hit).
  btc:    './images/tokens/btc.png',
  litbtc: './images/tokens/btc.png',
  usdc:   './images/tokens/usdc.png',
  usdt:   './images/tokens/usdt.png',
  bnb:    './images/tokens/bnb.png',
  xrp:    './images/tokens/xrp.png',
  pol:    './images/tokens/pol.png',
  matic:  './images/tokens/pol.png',
  avax:   './images/tokens/avax.png',
  // Wrapped forms wear the underlying coin's mark, as litbtc does. Both
  // trade on Ignite and had nothing but a letter tile before.
  // Fetched from trustwallet/assets (2026-12-21), each the asset's own brand
  // mark. Only symbols whose identity is unambiguous: Ignite's /v1/assets,
  // which would say what every ticker actually is, is region-checked and
  // unreadable from here, so ONE, HEX, ZETA and RLUSD are deliberately left
  // on their letter tiles rather than guessed at.
  ada:    './images/tokens/ada.png',
  dai:    './images/tokens/dai.png',
  kava:   './images/tokens/kava.png',
  zec:    './images/tokens/zec.png',
  zil:    './images/tokens/zil.png',
  weth:   './images/tokens/eth.png',
  wbnb:   './images/tokens/bnb.png',
  // Wrapped/bridged marks reuse their underlying asset's logo (matches the
  // pol/matic + litbtc/btc aliasing above). Without these, Swap's wLITHO /
  // LitETH render as a bare letter even in the new icon dropdown.
  wlitho: './images/tokens/litho.png',
  liteth: './images/tokens/eth.png',
};
export const REMOTE_ICONS: Record<string, string> = {
  // Fallbacks for coins we don't bundle yet. CoinGecko CDN; `large/`
  // variant — `small/` was occasionally returning placeholder ghosts.
  btc:    'https://assets.coingecko.com/coins/images/1/large/bitcoin.png',
  litbtc: 'https://assets.coingecko.com/coins/images/1/large/bitcoin.png',
  usdc:   'https://assets.coingecko.com/coins/images/6319/large/usdc.png',
  usdt:   'https://assets.coingecko.com/coins/images/325/large/Tether.png',
  bnb:    'https://assets.coingecko.com/coins/images/825/large/bnb-icon2_2x.png',
  xrp:    'https://assets.coingecko.com/coins/images/44/large/xrp-symbol-white-128.png',
};
export function iconFor(sym: string): string | null {
  const k = (sym || '').toLowerCase();
  return BUNDLED_ICONS[k] ?? REMOTE_ICONS[k] ?? null;
}

/** Coin icon composited over the brand-colour circle; ticker initial is
 *  the fallback when no icon resolves or the image errors. `className`
 *  carries the size/shape from the existing CSS (portfolio-icon etc). */
export function TokenAvatar({ sym, color, className, label, style }: {
  sym: string; color: string; className: string;
  /** Fallback text — defaults to the first letter; tx rows used 2. */
  label?: string;
  /** Extra style merged onto the wrapper (e.g. tx-avatar size overrides). */
  style?: React.CSSProperties;
}) {
  const [failed, setFailed] = useState(false);
  const src = failed ? null : iconFor(sym);
  return (
    <div className={className} style={{ background: color, position: 'relative', overflow: 'hidden', ...style }}>
      {/* Letter fallback — only when there's no image. An icon with
          transparent padding (e.g. Solana's official mark) doesn't fully
          cover the circle, so rendering the letter unconditionally let it
          show through around the logo. */}
      {!src && <span>{label ?? sym.slice(0, 1)}</span>}
      {src && (
        <img
          src={src}
          alt={sym}
          onError={() => setFailed(true)}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
        />
      )}
    </div>
  );
}

/* Rich coin dropdown — the native <select> the Send/Swap/Bridge modals used
   can't render an <img> inside an <option> (the OS draws option text and
   strips markup), so every picker showed bare ticker text with no logo. This
   custom dropdown renders a TokenAvatar per row — matching the extension's
   picker. Same value/onChange contract as a <select> so callers are a drop-in
   swap. Closes on outside-click. */
export interface CoinSelectItem { value: string; sym: string; color: string; label: string; sub?: string }
export function CoinSelect({ items, value, onChange, placeholder, style }: {
  items: CoinSelectItem[];
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  style?: React.CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const sel = items.find(i => i.value === value) ?? null;
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  return (
    <div className="coin-select" ref={ref} style={style}>
      <button type="button" className="coin-select-trigger" onClick={() => setOpen(o => !o)}>
        {sel ? (
          <>
            <TokenAvatar sym={sel.sym} color={sel.color} className="coin-select-avatar" label={sel.sym.slice(0, 2)} />
            <span className="coin-select-text"><span className="coin-select-sym">{sel.label}</span>{sel.sub && <span className="coin-select-sub">{sel.sub}</span>}</span>
          </>
        ) : (
          <span className="coin-select-sym" style={{ color: 'var(--text-muted)' }}>{placeholder ?? 'Select'}</span>
        )}
        <span className="coin-select-caret">▾</span>
      </button>
      {open && (
        <div className="coin-select-pop">
          {items.length === 0 && <div className="coin-select-empty">No assets available</div>}
          {items.map(i => (
            <button
              type="button"
              key={i.value}
              className={`coin-select-row ${i.value === value ? 'active' : ''}`}
              onClick={() => { onChange(i.value); setOpen(false); }}
            >
              <TokenAvatar sym={i.sym} color={i.color} className="coin-select-avatar" label={i.sym.slice(0, 2)} />
              <span className="coin-select-text"><span className="coin-select-sym">{i.label}</span>{i.sub && <span className="coin-select-sub">{i.sub}</span>}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
