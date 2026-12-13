// Copied from packages/sdk-core/src/swaps/ignite-escrow.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Getting funds INTO Ignite: the escrow rails they publish, and what the
 * wallet may honestly tell a user to do with them.
 *
 * Ignite takes deposits as ordinary on-chain transfers to an escrow address
 * it owns, one per chain, for a published list of assets. There is no
 * deposit API to call: the wallet's job is to name the right address, the
 * right token and the right minimum, and to refuse where the published
 * config does not actually describe a transfer anyone could make.
 *
 * Withdrawals are a different matter. The rails say `withdrawalsEnabled`,
 * but neither of Ignite's OpenAPI documents (market data 1.0.0, trading
 * 1.2.0) has an endpoint that starts one, so a wallet cannot. See
 * `IGNITE_WITHDRAWALS_UNSUPPORTED`.
 *
 * `/v1/escrow/config` is public and anonymous, like the market-data routes,
 * so it may be proxied where a browser needs that; the trading API may not.
 */
import { compareDecimalStrings, isDecimalString, toScaledBigInt } from './amount';
import { IgniteUnavailable, IGNITE_API_BASE, type IgniteFetch } from './ignite-market-data';
import { SwapResponseInvalid } from './validate';

/**
 * Why the wallet cannot offer a withdrawal.
 *
 * Kept as a named constant so a screen states the real reason rather than
 * implying the feature is merely unfinished.
 */
export const IGNITE_WITHDRAWAL_URL = 'https://ignite.trade/withdraw';

/**
 * Why the wallet cannot offer a withdrawal.
 *
 * Settled by Ignite (2026-12-11): there is no public endpoint and none is
 * planned, because a withdrawal needs the user's 2FA code and a wallet
 * signature on Ignite's own site. So this is permanent, not unfinished, and
 * the wallet's job is to send people to the right page.
 *
 * It also fixes what `withdrawalsEnabled` on a rail means: that the network
 * is open for withdrawals *there*, not that an API exists here.
 */
export const IGNITE_WITHDRAWALS_UNSUPPORTED =
  `Withdrawing needs your 2FA code and a signature on Ignite’s own site: ${IGNITE_WITHDRAWAL_URL}`;

export interface EscrowAsset {
  readonly symbol: string;
  /** The token contract. Null means the rail names no contract for it. */
  readonly address: string | null;
  readonly decimals: number;
  /** The chain's own coin rather than a token. */
  readonly native: boolean;
  /** Per-asset minimum in base units, where the rail sets one. */
  readonly minimumRaw: string | null;
}

export interface EscrowRail {
  readonly chain: string;
  readonly chainId: number;
  readonly standard: string;
  readonly escrowAddress: string;
  readonly depositsEnabled: boolean;
  readonly withdrawalsEnabled: boolean;
  /** Rail-wide minimum, as a human decimal string. */
  readonly minDepositHuman: string | null;
  readonly confirmations: number;
  readonly assets: readonly EscrowAsset[];
}

export interface EscrowConfig {
  readonly rails: readonly EscrowRail[];
}

/* ───────────────────────────── parsing ───────────────────────────── */

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SwapResponseInvalid(`${what} was not an object`);
  }
  return value as Record<string, unknown>;
}

/** An EVM address, or a refusal. Deposits go here: a typo is unrecoverable. */
function address(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new SwapResponseInvalid(`${what} was not an EVM address`);
  }
  return value;
}

function addressOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) ? value : null;
}

function parseAsset(value: unknown): EscrowAsset {
  const o = asRecord(value, 'EscrowAsset');
  const symbol = o.symbol;
  if (typeof symbol !== 'string' || symbol === '') throw new SwapResponseInvalid('EscrowAsset.symbol was not a string');
  const decimals = o.decimals;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new SwapResponseInvalid(`EscrowAsset.decimals was not a token precision: ${String(decimals)}`);
  }
  const minimumRaw = typeof o.minimumDepositRaw === 'string' && /^[0-9]+$/.test(o.minimumDepositRaw)
    ? o.minimumDepositRaw
    : null;
  return {
    symbol,
    address: addressOrNull(o.address),
    decimals,
    native: o.native === true,
    minimumRaw,
  };
}

function parseRail(value: unknown): EscrowRail {
  const o = asRecord(value, 'EscrowRail');
  if (!Array.isArray(o.assets)) throw new SwapResponseInvalid('EscrowRail.assets was not an array');
  const chainId = o.chainId;
  if (typeof chainId !== 'number' || !Number.isInteger(chainId)) {
    throw new SwapResponseInvalid('EscrowRail.chainId was not a chain id');
  }
  const confirmations = typeof o.confirmations === 'number' && Number.isInteger(o.confirmations)
    ? o.confirmations
    : 0;
  return {
    chain: typeof o.chain === 'string' ? o.chain : String(chainId),
    chainId,
    standard: typeof o.standard === 'string' ? o.standard : 'UNKNOWN',
    escrowAddress: address(o.escrowAddress, 'EscrowRail.escrowAddress'),
    depositsEnabled: o.depositsEnabled === true,
    withdrawalsEnabled: o.withdrawalsEnabled === true,
    minDepositHuman: isDecimalString(o.minDepositHuman) ? o.minDepositHuman : null,
    confirmations,
    assets: o.assets.map(parseAsset),
  };
}

export function parseEscrowConfig(body: unknown): EscrowConfig {
  const o = asRecord(body, 'EscrowConfig');
  if (!Array.isArray(o.rails)) throw new SwapResponseInvalid('EscrowConfig.rails was not an array');
  return { rails: o.rails.map(parseRail) };
}

/* ───────────────────────────── fetching ───────────────────────────── */

export interface EscrowRequestOptions {
  readonly apiBase?: string;
  readonly fetchImpl?: IgniteFetch;
  readonly timeoutMs?: number;
}

/** Ignite's published escrow rails. Public and anonymous. */
export async function fetchIgniteEscrowConfig(options: EscrowRequestOptions = {}): Promise<EscrowConfig> {
  const base = (options.apiBase ?? IGNITE_API_BASE).replace(/\/+$/, '');
  const impl = options.fetchImpl ?? (globalThis as { fetch?: IgniteFetch }).fetch;
  if (!impl) throw new IgniteUnavailable('No fetch implementation available', 'NETWORK');
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000) : undefined;
  let response: Awaited<ReturnType<IgniteFetch>>;
  try {
    response = await impl(`${base}/v1/escrow/config`, {
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
  } catch {
    const aborted = controller?.signal.aborted === true;
    throw new IgniteUnavailable(
      aborted ? 'Ignite did not answer in time' : 'Could not reach Ignite',
      aborted ? 'TIMEOUT' : 'NETWORK',
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!response.ok) {
    if (response.status === 451) throw new IgniteUnavailable('Ignite is not available in this location', 'RESTRICTED_JURISDICTION');
    if (response.status === 429) throw new IgniteUnavailable('Ignite is rate limiting us', 'RATE_LIMITED');
    throw new IgniteUnavailable(`Ignite answered ${response.status}`, 'SERVER_ERROR');
  }
  try {
    return parseEscrowConfig(await response.json());
  } catch (e) {
    if (e instanceof SwapResponseInvalid) throw e;
    throw new SwapResponseInvalid('Ignite sent an escrow config that is not JSON');
  }
}

/* ─────────────────────── what a user may be told ─────────────────────── */

/** A deposit the wallet can describe completely. */
export interface DepositTarget {
  readonly symbol: string;
  readonly chain: string;
  readonly chainId: number;
  /** Where the funds go. */
  readonly escrowAddress: string;
  /** Null for the chain's own coin; otherwise the token to transfer. */
  readonly tokenAddress: string | null;
  readonly native: boolean;
  readonly decimals: number;
  readonly confirmations: number;
  /** The larger of the rail minimum and any per-asset minimum, human units. */
  readonly minimumHuman: string | null;
}

/**
 * Deposit routes the wallet holds shut whatever the config says, keyed by
 * `chainId:SYMBOL`.
 *
 * Only Lithosphere LAX today. Ignite's config will carry its contract
 * address during a test-accounts-only phase, and a wallet that read the
 * config alone would open the route then — sending real funds into a test
 * phase. Each entry says what the user is told and what lifts it.
 */
export const IGNITE_HELD_DEPOSITS: Readonly<Record<string, string>> = Object.freeze({
  '9005:LAX': 'Ignite isn’t taking LAX deposits on Lithosphere yet. It is opening in stages, and the wallet will offer it once Ignite says the stage for everyone has started.',
});

/** The hold on a route, or null. Case- and spacing-insensitive on the
 *  symbol, because it comes from a remote config. */
export function depositHold(chainId: number, symbol: string): string | null {
  return IGNITE_HELD_DEPOSITS[`${chainId}:${symbol.trim().toUpperCase()}`] ?? null;
}

export type DepositRefusalCode =
  /** The rail is not taking deposits at all. */
  | 'DEPOSITS_DISABLED'
  /** Ignite lists no rail for that chain. */
  | 'NO_RAIL'
  /** The wallet holds this route shut until Ignite says otherwise, even
   *  though the config describes it (see IGNITE_HELD_DEPOSITS). */
  | 'HELD'
  /** The rail does not carry that asset. */
  | 'ASSET_NOT_ON_RAIL'
  /** The rail names a token standard but no contract to transfer. */
  | 'NO_TOKEN_ADDRESS';

export interface DepositRefusal {
  readonly code: DepositRefusalCode;
  readonly reason: string;
}

export type DepositAnswer =
  | { readonly ok: true; readonly target: DepositTarget }
  | { readonly ok: false; readonly refusal: DepositRefusal };

export function railFor(config: EscrowConfig | null, chainId: number): EscrowRail | null {
  return config?.rails.find(r => r.chainId === chainId) ?? null;
}

/** Every chain that will currently take a deposit of this asset. */
export function railsAccepting(config: EscrowConfig | null, symbol: string): readonly EscrowRail[] {
  const want = symbol.trim().toUpperCase();
  return (config?.rails ?? []).filter(r =>
    r.depositsEnabled && r.assets.some(a => a.symbol.toUpperCase() === want));
}

/**
 * Everything needed to make a deposit, or the reason there is nothing to
 * show.
 *
 * The refusal that matters most in practice is NO_TOKEN_ADDRESS. Ignite's
 * Lithosphere rail is published as `standard: "ERC20"` but lists LAX with a
 * null contract — and the LAX on Lithosphere is not an ERC-20 at all, it is
 * a Lithic token behind the native gateway. There is no transfer a wallet
 * could build from that, so the wallet says so instead of inviting someone
 * to improvise with their own funds.
 *
 * Ignite confirmed what that null means (2026-12-10): Lithic LAX on
 * Lithosphere cannot be deposited yet, and when it opens it will trade only
 * on Lithosphere pairs. So the refusal says "not yet" rather than asking
 * the user to go and find out.
 *
 * And it stays refused even if a contract address appears in the config.
 * Ignite asked for exactly that (2026-12-11): "please wait for our message
 * rather than watching the address field, because the first phase is for
 * test accounts only". A config-driven wallet would otherwise open the
 * route the moment their test phase went live and send real user funds into
 * it. `IGNITE_HELD_DEPOSITS` is that hold, and only a release lifts it.
 */
export function depositTargetFor(
  config: EscrowConfig | null,
  symbol: string,
  chainId: number,
): DepositAnswer {
  const rail = railFor(config, chainId);
  if (!rail) {
    return { ok: false, refusal: { code: 'NO_RAIL', reason: `Ignite lists no deposit route on chain ${chainId}.` } };
  }
  if (!rail.depositsEnabled) {
    return { ok: false, refusal: { code: 'DEPOSITS_DISABLED', reason: `Ignite is not taking ${rail.chain} deposits right now.` } };
  }
  const want = symbol.trim().toUpperCase();
  /* Before anything the config says: a route the wallet holds shut stays
     shut, address or no address. Checked here rather than in each client so
     one place decides it. */
  const held = depositHold(chainId, want);
  if (held) return { ok: false, refusal: { code: 'HELD', reason: held } };

  const asset = rail.assets.find(a => a.symbol.toUpperCase() === want);
  if (!asset) {
    return { ok: false, refusal: { code: 'ASSET_NOT_ON_RAIL', reason: `Ignite does not take ${symbol} deposits on ${rail.chain}.` } };
  }
  if (!asset.native && !asset.address) {
    return {
      ok: false,
      refusal: {
        code: 'NO_TOKEN_ADDRESS',
        reason: `Ignite isn’t taking ${asset.symbol} deposits on ${rail.chain} yet — it publishes no contract address for it, so there is no transfer the wallet could build.`,
        /* For LAX on Lithosphere this branch is unreachable: the hold above
           answers first, and keeps answering once an address appears. */
      },
    };
  }

  const railMin = rail.minDepositHuman;
  const assetMin = asset.minimumRaw ? fromRaw(asset.minimumRaw, asset.decimals) : null;
  const minimumHuman = railMin && assetMin
    ? (compareDecimalStrings(railMin, assetMin) >= 0 ? railMin : assetMin)
    : (railMin ?? assetMin);

  return {
    ok: true,
    target: {
      symbol: asset.symbol,
      chain: rail.chain,
      chainId: rail.chainId,
      escrowAddress: rail.escrowAddress,
      tokenAddress: asset.native ? null : asset.address,
      native: asset.native,
      decimals: asset.decimals,
      confirmations: rail.confirmations,
      minimumHuman,
    },
  };
}

/**
 * Everything that must stop a deposit SEND, in the order a user meets it.
 *
 * Shared by every client because each one of these is the last thing
 * between a user and funds that cannot be recalled, and the sentences
 * should not drift between four implementations. `canSign` is the one
 * thing only the client knows: whether its own signer handles this chain.
 */
export function depositSendRefusals(
  target: DepositTarget | null,
  amount: string,
  options: { readonly canSign: boolean },
): string[] {
  if (!target) return ['Pick an asset and a chain Ignite can take.'];
  const problems = [...depositAmountProblems(amount.trim(), target)];
  if (!options.canSign) {
    problems.push(`This wallet cannot sign on ${target.chain} (chain ${target.chainId}), so it cannot send this deposit.`);
  }
  if (!target.native && !target.tokenAddress) {
    // depositTargetFor already refuses this; checked again because this is
    // the last gate before a signature.
    problems.push('Ignite published no token contract for this route.');
  }
  return problems;
}

/** A base-units integer as a human decimal string. */
function fromRaw(raw: string, decimals: number): string {
  const negative = raw.startsWith('-');
  const digits = (negative ? raw.slice(1) : raw).padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals) || '0';
  const fraction = decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, '') : '';
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/**
 * What a user has to know before depositing this asset on this chain, or
 * null when there is nothing chain-specific to say.
 *
 * LAX is the case. Ignite keeps one balance row per chain and token and
 * never merges them, and a market will only spend LAX that arrived on the
 * market's own chain (confirmed by Ignite, 2026-12-10): Ethereum LAX for
 * its chain 1 pairs, BNB Chain LAX for its chain 56 pairs, Base LAX for
 * USDC/LAX. So LAX deposited on the wrong chain is credited and then
 * refused by the market the user wanted (`LAX_PROVENANCE_REQUIRED`), and
 * the wallet cannot withdraw it. Said before the transfer, not after.
 */
export function depositChainNote(target: DepositTarget): string | null {
  if (target.symbol.trim().toUpperCase() !== 'LAX') return null;
  return `LAX deposited on ${target.chain} only trades in Ignite’s ${target.chain} markets. Check which chain your market is on first.`;
}

/**
 * The chain to offer first for a deposit: the one the market being traded
 * settles on, when Ignite can actually take the asset there.
 *
 * `usable` is whether a chain's rail describes a transfer the wallet could
 * make. Falls back to the first usable rail, then the first rail, so a
 * market on a chain with no rail changes nothing.
 */
export function preferredDepositChain(
  rails: readonly EscrowRail[],
  usable: (chainId: number) => boolean,
  marketChainId: number | null | undefined,
): number | null {
  if (!rails.length) return null;
  const forMarket = marketChainId == null
    ? undefined
    : rails.find(r => r.chainId === marketChainId && usable(r.chainId));
  return (forMarket ?? rails.find(r => usable(r.chainId)) ?? rails[0]).chainId;
}

/**
 * What is wrong with a deposit amount, in the rail's own terms.
 *
 * Below the minimum is the one that costs real money: the transfer
 * succeeds on-chain and the venue does not credit it.
 */
export function depositAmountProblems(amount: string, target: DepositTarget): string[] {
  const problems: string[] = [];
  if (!isDecimalString(amount)) return ['Enter an amount.'];
  if (toScaledBigInt(amount, target.decimals) <= 0n) problems.push('The amount must be above zero.');
  if (target.minimumHuman && compareDecimalStrings(amount, target.minimumHuman) < 0) {
    problems.push(
      `Ignite’s smallest ${target.symbol} deposit on ${target.chain} is ${target.minimumHuman}. Less can be lost.`,
    );
  }
  return problems;
}
