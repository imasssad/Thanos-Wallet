/**
 * Lithosphere ecosystem tokens — single source of truth for the wallet UI.
 *
 * Confirmed on-chain by Litho infra team 2026-06-10 (kmp/kamet-network-config).
 * Most addresses here are on Makalu (chain 700777 — still testnet) and the
 * verified source-of-truth lives at
 * packages/sdk-core/src/tokens/makalu-lep100-source.ts.
 *
 * LAX is the exception: it is the Lithic token on LITHO mainnet, carries no
 * ERC-20 address, and is read through the native gateway (lib/native-lax.ts).
 *
 * Icon paths point at `apps/web/public/images/tokens/{file}`. The 2026-06
 * client icon pack (litho/jot/lax/colle/image/agii/fgpt/musa/atua) is
 * committed there — per the client, the marks are pre-sized for visual
 * parity with the BTC/ETH logos, so render them as-is (no extra scaling).
 * Tokens with `icon: ''` have no bundled asset and resolve their logo at
 * runtime via lib/token-logos.ts (CoinGecko CDN) — BTC, SOL, ATOM, LitBTC.
 *
 * `color` is the brand-circle fallback AND the backdrop a transparent
 * icon (e.g. furgpt) is composited onto — so it MUST match the icon's
 * actual hue, not an arbitrary value.
 */

export type Token = {
  /** Ticker. Used as React keys and shown to users. */
  sym:       string;
  /** Full name (e.g. 'Lithosphere'). */
  name:      string;
  /** Where it lives. 'native' for the chain coin. */
  chain:     'Lithosphere' | 'Makalu' | 'Kamet' | 'Bitcoin' | 'EVM' | 'Solana' | 'Cosmos';
  /** Contract address. `null` for a chain's native gas coin, and for a
   *  Lithic token, which has no ERC-20 contract at all — see `lithic`. */
  address:   string | null;
  /** A Lithic token: it lives behind the LithoVM gateway rather than at an
   *  ERC-20 address, and is read with sdk-core's Lithic reader. It is NOT a
   *  native coin — on Lithosphere only LITHO is that (the gas and governance
   *  coin). Anything rendering `address: null` as "Native coin" must check
   *  this first (client, 2026-12-05). */
  lithic?:   true;
  /** A Lithic token's target behind the gateway. Not an ERC-20 address: no
   *  code lives there, so never call balanceOf or transfer on it. */
  nativeTarget?: string;
  /** Decimals — 18 for all LEP100 (ERC-20) tokens. */
  decimals:  number;
  /** Brand color (used for avatar dot when image isn't loaded). */
  color:     string;
  /** Public path for the token icon (PNG/SVG). Falls back to avatar dot. */
  icon:      string;
  /** USD price floor — used only as a fallback when the live oracle in
   *  lib/pricing.ts can't resolve a symbol (e.g. obscure tokens not on
   *  CoinGecko). Real prices come from usePrices() at runtime. */
  priceUsd:  number;
  /** Deprecated — kept for legacy callers but always '0'. Live balances
   *  come from useLiveBalances() (wallet RPC + indexer + mempool.space). */
  balance:   string;
  /** Deprecated — kept for legacy callers but always 0. Live 24h change
   *  comes from CoinGecko via usePrices(). */
  change24h: number;
};

/**
 * Pricing rules:
 *   LAX, LITHO, JOT, FGPT, MUSA, IMAGE, COLLE — priced live from Ignite's
 *     own book and from nothing else. `priceUsd: 0` below means exactly
 *     that: this table holds no price for them, and a screen shows "—"
 *     until Ignite answers. The old constants (LAX pegged at 1.0001, LITHO
 *     fixed at 8.82, JOT a 0.50 placeholder) are gone — Ignite had LITHO
 *     near 6.80 and JOT near 0.099, so they were not cautious, they were
 *     wrong.
 *   LitBTC, SOL, BTC, ATOM — fetched live from CoinGecko; Ignite does not
 *     list them. The numbers here are a pre-fetch placeholder only.
 * See apps/web/lib/pricing.ts for the fetcher + cache, and
 * packages/sdk-core/src/swaps/ignite-pricing.ts for the Ignite half.
 *
 * A `priceUsd` of 0 is the "no static price" marker: every fallback path
 * must read it as unknown and render "—", never as $0.00 and never as a
 * number of its own.
 */
export const TOKENS: Token[] = [
  {
    sym: 'LITHO',
    name: 'Lithosphere',
    chain: 'Makalu',
    address: null, // native gas coin
    decimals: 18,
    color: '#3b7af7',
    icon: '/images/tokens/litho.png',  // 2026-06 client icon pack (sized to match BTC etc.)
    priceUsd: 0,            // no static price — Ignite prices LITHO (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'LitBTC',
    name: 'Bitcoin (wrapped on Lithosphere)',
    chain: 'Makalu',
    address: '0xC4645CA5411D6E27556780AB4cdd0DF7e609df74',
    decimals: 18,
    color: '#f7931a',
    icon: '',               // no bundled asset — token-logos resolves litbtc → bitcoin CDN
    priceUsd: 63200,        // fetched live — pricing.ts overrides this on load
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'JOT',
    name: 'Jot Art',
    chain: 'Makalu',
    address: '0xEF2f35f6d0fb7DC9E87b8ca8252AE2E6ffb2a25e',
    decimals: 18,
    color: '#ef4444',       // red — matches the Jot-red coin Esha pinned (2026-06)
    icon: '/images/tokens/jot.png',
    priceUsd: 0,            // no static price — Ignite prices JOT (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'LAX',
    name: 'Lithosphere Algorithmic',
    // The Lithic LAX on LITHO mainnet (chain 9005). It is NOT an ERC-20: it
    // lives behind the native gateway at 0x29147bEb…86df3 and is read with
    // sdk-core's Lithic reader (lib/native-lax.ts), so there is no contract
    // address to put here. This row used to carry the Makalu testnet LAX
    // (0x1Cde2Ca6…4B8d) — removed 2026-12-04 at the client's request: Thanos
    // ships the Lithic LAX only, and a testnet address under a mainnet
    // asset's name is how someone ends up sending to the wrong place.
    chain: 'Lithosphere',
    address: null,
    lithic: true,
    nativeTarget: '0x29147bEbb1C49C3a54aA464137611FE708886df3',
    decimals: 18,
    color: '#2f6bff',       // blue — matches the full-bg lax.png coin
    icon: '/images/tokens/lax.png',
    priceUsd: 0,            // no static price — Ignite prices LAX (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'DGN',
    name: 'Degens',
    // The second Lithic token on LITHO mainnet, and like LAX above it is not an
    // ERC-20: no contract code at its address, read through the gateway. The
    // explorer types it LEP100 exactly as it types every ERC-20 it carries, so
    // the `runtime` field is what tells them apart — it says `lithic` for this
    // and for LAX, and `evm` for everything else on the chain.
    chain: 'Lithosphere',
    address: null,
    lithic: true,
    nativeTarget: '0x4fD298618fBb1f58Ce80C5CaF2A0CD38F242bE46',
    decimals: 18,
    color: '#60c000',       // green — the dominant tone of the dgn.png coin
    icon: '/images/tokens/dgn.png',
    // No static price and none from Ignite either: the venue lists no DGN
    // market, so this row carries a balance and no valuation rather than a
    // number nobody quoted.
    priceUsd: 0,
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'COLLE',
    name: 'Colle AI',
    // Verified on Makalu by Litho infra 2026-06-10 (was truncated to 32 hex chars).
    address: '0x10D4BB600c96e9243E2f50baFED8b2478F25af61',
    chain: 'Makalu',
    decimals: 18,
    color: '#29b6d8',       // teal — matches the colle.png circuit accent
    icon: '/images/tokens/colle.png',
    priceUsd: 0,            // no static price — Ignite prices COLLE (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    sym: 'IMAGE',
    name: 'Imagen Network',
    chain: 'Makalu',
    address: '0xAcD98E323968647936887aD4934e64B01060727e',
    decimals: 18,
    color: '#22d3ee',
    icon: '/images/tokens/image.png',  // 2026-06 client icon pack
    priceUsd: 0,            // no static price — Ignite prices IMAGE (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    // FGPT — on-chain name() returns "FurGPT", symbol() "FGPT" (re-verified
    // live via eth_call 2026-06-15). Litho-side lists that map FurGPT to
    // 0xDB829be are wrong — that contract is on-chain "Mansa AI"/MUSA (see
    // the MUSA entry below). Same project as the furgpt.org dApp tile.
    sym: 'FGPT',
    name: 'FurGPT',
    chain: 'Makalu',
    address: '0x151ef362eA96853702Cc5e7728107e3961fbD22e',
    decimals: 18,
    color: '#a855f7',
    icon: '/images/tokens/fgpt.png',   // real FGPT mark from the 2026-06 client icon pack
    priceUsd: 0,            // no static price — Ignite prices FGPT (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  {
    // MUSA — on-chain name() returns "Mansa AI" (verified via eth_call
    // 2026-06-12). Matches the mansa.world dApp tile.
    sym: 'MUSA',
    name: 'Mansa AI',
    chain: 'Makalu',
    address: '0xDB829befCF8E582379E2c034FA2589b8D2EA1c5D',
    decimals: 18,
    color: '#a855f7',
    icon: '/images/tokens/musa.png',   // 2026-06 client icon pack
    priceUsd: 0,            // no static price — Ignite prices MUSA (see pricing.ts)
    balance: '0',
    change24h: 0,
  },
  // ─── Solana ────────────────────────────────────────────────────────────
  // Native SOL: `address: null` follows the same convention as LITHO. The
  // wallet derives a Solana keypair from the BIP39 seed at the SLIP-0010
  // path m/44'/501'/0'/0' (handled by sdk-core's deriveSolanaKeypair).
  // Recipients on this row use base58 PublicKey strings, not 0x / litho1.
  {
    sym: 'SOL',
    name: 'Solana',
    chain: 'Solana',
    address: null, // native
    decimals: 9,
    color: '#14f195',
    icon: '/images/tokens/sol.png',  // official solana.com/branding logomark (rendered from canonical SVG)
    priceUsd: 150.00,       // fetched live from CoinGecko via pricing.ts
    balance: '0',
    change24h: 0,
  },
  // ─── Bitcoin ───────────────────────────────────────────────────────────
  // Native BTC at BIP84 segwit path m/84'/0'/0'/0/0 → bc1q… address.
  // UTXO management + PSBT signing handled by sdk-core's BitcoinClient
  // talking to mempool.space. Recipients on this row use legacy /
  // segwit / bech32 / taproot addresses, not 0x / litho1.
  {
    sym: 'BTC',
    name: 'Bitcoin',
    chain: 'Bitcoin',
    address: null, // native
    decimals: 8,
    color: '#f7931a',
    icon: '',               // no bundled asset — token-logos resolves btc → CoinGecko CDN
    priceUsd: 63200,        // fetched live from CoinGecko via pricing.ts
    balance: '0',
    change24h: 0,
  },
  // ─── Cosmos Hub ───────────────────────────────────────────────────────
  // ATOM at BIP44 path m/44'/118'/0'/0/0 → cosmos1… bech32. Send + sign
  // via @cosmjs/stargate (see lib/cosmos.ts). Recipients on this row
  // must be cosmos1-prefixed bech32 addresses.
  {
    sym: 'ATOM',
    name: 'Cosmos Hub',
    chain: 'Cosmos',
    address: null, // native
    decimals: 6,
    color: '#6f7390',
    icon: '/images/tokens/atom.png',  // bundled — cropped CoinGecko logo
    priceUsd: 8.50,         // fetched live from CoinGecko via pricing.ts
    balance: '0',
    change24h: 0,
  },
  // NOTE: the old IGNITE + QUANTT rows were removed (2026-06-12). Neither
  // exists as a Makalu LEP100 contract — they shipped with zero-address
  // placeholders and rendered as real assets in the UI. Ignite is a dApp
  // (Discover tile), and the only Quantt-family token on-chain is QTT on
  // Kamet (0x16EE7127C9E03e29ca5727e23dd7CB03D283cDBe) — add a Kamet row
  // for it when the wallet grows a Kamet network switch.
];

/** Quick lookup by ticker. */
export const TOKEN_BY_SYM: Record<string, Token> =
  Object.fromEntries(TOKENS.map(t => [t.sym, t]));

/* ─── Swap-only stablecoins ─────────────────────────────────────────────
 * USDC / USDT / DAI are quotable swap counter-assets, NOT Makalu LEP100s —
 * they have no on-chain Makalu address, so they're deliberately kept OUT of
 * TOKENS (which would make the portfolio indexer query phantom balances).
 * They appear only in the Swap token pickers, priced ~$1 for display. */
export const SWAP_STABLES: Array<{ sym: string; name: string; priceUsd: number; color: string }> = [
  { sym: 'USDC', name: 'USD Coin',     priceUsd: 1.0, color: '#2775ca' },
  { sym: 'USDT', name: 'Tether USD',   priceUsd: 1.0, color: '#26a17b' },
  { sym: 'DAI',  name: 'Dai',          priceUsd: 1.0, color: '#f5ac37' },
];

/** USD price for any swap-eligible symbol (TOKENS first, then stables). */
export function swapPriceUsd(sym: string): number {
  return TOKEN_BY_SYM[sym]?.priceUsd
    ?? SWAP_STABLES.find(s => s.sym === sym)?.priceUsd
    ?? 1;
}

/* ─── Fixed swap cross-rates ─────────────────────────────────────────────
 * LITHO and LAX are fixed-price; the LAX↔stable and stable↔stable rates are
 * pinned by the Litho team (2026-06-16), not derived from a DEX/oracle:
 *   1 LAX = 1.0001 USDC · 1 LAX = 1.0003 USDT · 1 LAX = 1.0004 DAI
 * The stable↔stable legs are derived from those anchors. Keyed "FROM/TO" =
 * how many TO units one FROM unit buys. swapRateFor() falls back to null so
 * callers use the live/indicative price-table rate for every other pair. */
const _LAX = { USDC: 1.0001, USDT: 1.0003, DAI: 1.0004 } as const;
export const FIXED_SWAP_RATES: Record<string, number> = (() => {
  const r: Record<string, number> = {};
  for (const [s, v] of Object.entries(_LAX)) {
    r[`LAX/${s}`] = v;          // 1 LAX -> v stable
    r[`${s}/LAX`] = 1 / v;      // reverse
  }
  // stable -> stable: (LAX->TO) / (LAX->FROM)
  const stables = Object.keys(_LAX) as Array<keyof typeof _LAX>;
  for (const a of stables) for (const b of stables) {
    if (a !== b) r[`${a}/${b}`] = _LAX[b] / _LAX[a];
  }
  return r;
})();

/** Pinned cross-rate for a pair (TO units per 1 FROM), or null if none. */
export function swapRateFor(from: string, to: string): number | null {
  return FIXED_SWAP_RATES[`${from}/${to}`] ?? null;
}

/** Canonical Lithosphere explorer host per chain (Litho-confirmed
 *  2026-06-15). Chain-aware so links never go stale post-Kamet-migration —
 *  do NOT hard-code makalu.litho.ai as the permanent explorer. */
export function lithoExplorerBase(chain: Token['chain']): string {
  if (chain === 'Lithosphere') return 'https://lithoscan.ai';
  return chain === 'Kamet' ? 'https://explorer-3.litho.ai' : 'https://makalu.litho.ai';
}

/** Explorer URL for a token (or 'native' for the chain coin). */
export function explorerUrl(t: Token): string {
  return `${lithoExplorerBase(t.chain)}/token/${t.address ?? 'native'}`;
}
