// Copied from packages/sdk-core/src/swaps/messages.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * What to tell the user when a swap provider fails.
 *
 * Previously a provider could fail and the UI would quietly show the other
 * one's route, or the indicative price table, with no indication that
 * anything had gone wrong. That made a completely broken integration
 * indistinguishable from "the other route simply priced better" — which is
 * exactly how a non-functional Ignite client survived unnoticed.
 *
 * A provider the server has switched off is NOT a failure and is never
 * mentioned: the user did not lose anything they were promised.
 */

export interface ProviderOutcome {
  /** Was this provider asked at all? A disabled provider stays silent. */
  enabled: boolean;
  /** How the user knows it: "Bridge", "DEX". */
  label:   string;
  result:  PromiseSettledResult<unknown>;
}

function failureOf(o: ProviderOutcome): string | null {
  if (!o.enabled || o.result.status !== 'rejected') return null;
  const reason = (o.result as PromiseRejectedResult).reason;
  const message = reason instanceof Error ? reason.message : String(reason ?? '');
  return message.trim() || `${o.label} did not answer`;
}

/** Message for "nothing quoted at all". Never null — the caller is in a
 *  failed state and the user must be told something. */
export function describeQuoteFailure(...outcomes: ProviderOutcome[]): string {
  const failed = outcomes.filter((o) => failureOf(o) !== null);
  if (failed.length === 0) {
    // Everything was switched off, so there was nothing to fail.
    return 'No swap route is available right now — showing an indicative rate';
  }
  if (failed.length === 1) {
    return `${failed[0].label} unavailable: ${failureOf(failed[0])} — showing an indicative rate`;
  }
  return `${failed.map((o) => o.label).join(' + ')} unavailable — showing an indicative rate`;
}

/** Message for "one route answered, another was asked and failed", or null
 *  when there is nothing to report. The user is being shown a single route
 *  rather than the better of two, and should know. */
export function describePartialFailure(...outcomes: ProviderOutcome[]): string | null {
  const failed = outcomes.filter((o) => failureOf(o) !== null);
  if (failed.length === 0) return null;
  return `${failed.map((o) => o.label).join(' + ')} unavailable — this is the only route found, not the best of several`;
}
