/**
 * The token icon pack and the coin avatar every screen uses.
 *
 * Lifted out of main.tsx so a panel in its own file (the Ignite swap screen)
 * can draw the same avatar the asset rows and the Send sheet draw.
 */
import React, { useState } from 'react';

/* ──────────────────────── Token icon ──────────────────────── */

/* Bundled client icon pack lives in public/images/tokens/ (served at
   the extension root). Mainstream coins fall through to a CoinGecko
   CDN logo. Mirrors the web TokenIcon + mobile token-icons resolver. */
export const BUNDLED_ICONS: Record<string, string> = {
  // 2026-06 client icon pack — pre-sized for parity with BTC/ETH marks.
  litho:  '/images/tokens/litho.png',
  jot:    '/images/tokens/jot.png',
  lax:    '/images/tokens/lax.png',
  // DGN, the second Lithic token (native-lithic.ts). The mark is the Degens
  // coin from the client's own Degens Launch artwork, confirmed by the client
  // as DGN's; the Degens Casino wordmark beside it in the dapp pack is the
  // venue's brand, not the token's, and is illegible at this size anyway.
  dgn:    '/images/tokens/dgn.png',
  colle:  '/images/tokens/colle.png',
  image:  '/images/tokens/image.png',
  agii:   '/images/tokens/agii.png',
  fgpt:   '/images/tokens/fgpt.png',
  musa:   '/images/tokens/musa.png',
  atua:   '/images/tokens/atua.png',
  ignite: '/images/tokens/ignite.png',
  quantt: '/images/tokens/quantt.png',
  atom:   '/images/tokens/atom.png',
  eth:    '/images/tokens/eth.png',
  trx:    '/images/tokens/trx.png',
  hype:   '/images/tokens/hype.png',
  sol:    '/images/tokens/sol.png',  // official solana.com/branding logomark
  // Bundled locally — these were fetched from assets.coingecko.com at runtime,
  // a remote image request on every popup open that MV3 review flags (and that
  // the privacy policy didn't disclose). Now zero external image loads: the
  // CoinGecko logomarks are downsized into the token pack at /images/tokens/.
  btc:    '/images/tokens/btc.png',
  litbtc: '/images/tokens/btc.png',
  usdc:   '/images/tokens/usdc.png',
  usdt:   '/images/tokens/usdt.png',
  bnb:    '/images/tokens/bnb.png',
  xrp:    '/images/tokens/xrp.png',
  pol:    '/images/tokens/pol.png',    // Polygon (POL, ex-MATIC)
  matic:  '/images/tokens/pol.png',    // legacy ticker alias
  avax:   '/images/tokens/avax.png',   // Avalanche C-Chain
  // Wrapped forms wear the underlying coin's mark, the same way litbtc does
  // above. Both trade on Ignite and had nothing but a letter tile before.
  // Fetched from trustwallet/assets (2026-12-21), each the asset's own brand
  // mark. Only symbols whose identity is unambiguous: Ignite's /v1/assets,
  // which would say what every ticker actually is, is region-checked and
  // unreadable from here, so ONE, HEX, ZETA and RLUSD are deliberately left
  // on their letter tiles rather than guessed at.
  ada:    '/images/tokens/ada.png',
  dai:    '/images/tokens/dai.png',
  kava:   '/images/tokens/kava.png',
  zec:    '/images/tokens/zec.png',
  zil:    '/images/tokens/zil.png',
  weth:   '/images/tokens/eth.png',
  wbnb:   '/images/tokens/bnb.png',
};
export function iconFor(sym: string): string | null {
  const k = (sym || '').toLowerCase();
  return BUNDLED_ICONS[k] ?? null;
}

/** Coin avatar — icon composited over the brand-colour circle, with the
 *  ticker initial as the fallback when no icon resolves or it errors. */

export function TokenAvatar({ sym, color, className = 'row-avatar', style }: {
  sym: string;
  color: string;
  /** Size/shape comes from CSS; the picker uses its own smaller class. */
  className?: string;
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
      {!src && <span>{sym.slice(0, 1)}</span>}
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
