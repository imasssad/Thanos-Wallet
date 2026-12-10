/**
 * Putting funds into Ignite.
 *
 * Ignite takes deposits as plain on-chain transfers to an escrow address it
 * owns — there is no deposit call to make — so this screen's whole job is to
 * name the right address, chain, token and minimum, and to refuse where the
 * published rail does not describe a transfer anyone could actually make.
 *
 * It deliberately does not send anything. The amounts here leave the
 * wallet's custody for good, the address comes from a remote config, and
 * the one case we know is ambiguous (LAX on Lithosphere) is exactly the one
 * a wallet should not improvise around. The user sends from the Send screen
 * with the address in front of them.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { CoinSelect } from './CoinSelect';
import {
  IGNITE_WITHDRAWALS_UNSUPPORTED, depositAmountProblems,
  depositableSymbols, useDepositRoutes, useIgniteEscrow,
} from '../../lib/ignite-escrow';
import {
  chainSupport, depositSendProblems, useDepositSend,
} from '../../lib/ignite-deposit-send';

function Row({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="fee-row" style={{ alignItems: 'flex-start' }}>
      <span>{label}</span>
      <span style={{
        fontWeight: 600, textAlign: 'right', wordBreak: 'break-all',
        fontFamily: mono ? 'var(--font-mono, monospace)' : undefined,
      }}>{children}</span>
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }).catch(() => { /* a browser that refuses the clipboard still shows the address */ });
      }}
      style={{
        background: 'none', border: '1px solid var(--border-subtle)', borderRadius: 8,
        color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12, padding: '3px 8px',
      }}
    >{done ? 'Copied' : 'Copy'}</button>
  );
}

export function IgniteDepositPanel({ initialSymbol }: { initialSymbol?: string }) {
  const { loading, config, error } = useIgniteEscrow(true);
  const symbols = useMemo(() => depositableSymbols(config), [config]);
  const [symbol, setSymbol] = useState(initialSymbol?.toUpperCase() ?? 'USDC');
  const { rails, answerFor } = useDepositRoutes(config, symbol);
  const [chainId, setChainId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  const [confirming, setConfirming] = useState(false);
  const { busy, error: sendError, result, send, reset } = useDepositSend();

  useEffect(() => {
    if (symbols.length && !symbols.includes(symbol)) setSymbol(symbols[0]);
  }, [symbols]);

  // Changing the asset, chain or amount invalidates whatever was about to
  // be confirmed: the confirmation names a specific transfer.
  useEffect(() => { setConfirming(false); reset(); }, [symbol, chainId, amount, reset]);

  // Prefer a chain that can actually take it: the first rail whose config
  // describes a transfer, rather than simply the first listed.
  useEffect(() => {
    if (!rails.length) { setChainId(null); return; }
    if (chainId !== null && rails.some(r => r.chainId === chainId)) return;
    const usable = rails.find(r => answerFor(r.chainId).ok) ?? rails[0];
    setChainId(usable.chainId);
  }, [rails, answerFor]);

  if (loading) {
    return <div style={{ padding: '14px 4px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12 }}>Loading Ignite’s deposit routes…</div>;
  }
  if (error || !config) {
    return (
      <div style={{ padding: '14px 4px', color: 'var(--text-secondary)', fontSize: 14, lineHeight: 1.5 }}>
        <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>Deposit routes unavailable</div>
        {error ?? 'Ignite published no deposit rails.'}
      </div>
    );
  }

  const answer = chainId === null ? null : answerFor(chainId);
  const target = answer?.ok ? answer.target : null;
  const problems = target && amount.trim() ? depositAmountProblems(amount.trim(), target) : [];
  const support = chainSupport(target);
  const sendProblems = target ? depositSendProblems(target, amount) : ['Pick a route Ignite can take.'];
  /** What stops the send that the amount checks above have not already
   *  said. Repeating a sentence twice on one screen reads as two faults. */
  const sendBlockers = sendProblems.filter(p => !problems.includes(p));

  return (
    <div style={{ marginTop: 14 }}>
      <label className="field-label">Deposit</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <CoinSelect
          ariaLabel="Asset to deposit"
          value={symbol}
          onChange={setSymbol}
          items={symbols.map(s => ({ value: s, label: s, sym: s }))}
          style={{ flex: '0 0 124px' }}
        />
        {/* A chain Ignite cannot take this asset on stays selectable, and
            is marked. Disabling it would tidy the list at the cost of the
            explanation below — which is the part that tells someone not to
            send Lithosphere LAX by hand. */}
        <CoinSelect
          ariaLabel="Chain to deposit on"
          value={chainId === null ? '' : String(chainId)}
          onChange={v => setChainId(Number(v))}
          placeholder="Network"
          items={rails.map(r => ({
            value: String(r.chainId),
            label: r.chain,
            sub: answerFor(r.chainId).ok ? `${r.confirmations} confirmations` : 'Not available — tap to see why',
          }))}
          style={{ flex: 1 }}
        />
      </div>

      {rails.length === 0 && (
        <div style={{ marginTop: 10, fontSize: 14, color: 'var(--text-secondary)' }}>
          Ignite is not taking {symbol} deposits on any chain right now.
        </div>
      )}

      {answer && !answer.ok && (
        <div style={{
          marginTop: 10, padding: '10px 12px', borderRadius: 10, fontSize: 14, lineHeight: 1.5,
          background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.3)',
          color: 'var(--text-secondary)',
        }}>
          <strong style={{ color: 'var(--amber, #fbbf24)' }}>The wallet can’t set this deposit up.</strong>
          <div style={{ marginTop: 4 }}>{answer.refusal.reason}</div>
          {answer.refusal.code === 'NO_TOKEN_ADDRESS' && (
            <div style={{ marginTop: 4 }}>
              Don’t send it by hand either: a transfer the venue cannot match to a deposit is not
              refunded by anything the wallet controls.
            </div>
          )}
        </div>
      )}

      {target && (
        <>
          <div style={{ marginTop: 12 }}>
            <Row label="Send to" mono>
              <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                {target.escrowAddress}
                <CopyButton value={target.escrowAddress}/>
              </span>
            </Row>
            <Row label="Network">{target.chain} (chain {target.chainId})</Row>
            <Row label="Asset">
              {target.native ? `${target.symbol} — the chain’s own coin` : `${target.symbol} token`}
            </Row>
            {!target.native && target.tokenAddress && (
              <Row label="Token contract" mono>{target.tokenAddress}</Row>
            )}
            {target.minimumHuman && <Row label="Minimum">{target.minimumHuman} {target.symbol}</Row>}
            <Row label="Credited after">{target.confirmations} confirmations</Row>
          </div>

          <div style={{ marginTop: 10 }}>
            <label className="field-label">Check an amount</label>
            <input
              className="field"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              type="number"
              min="0"
              placeholder="0.00"
              aria-label={`Amount of ${target.symbol} to deposit`}
              style={{ width: '100%' }}
            />
            {problems.map(p => (
              <div key={p} style={{ marginTop: 6, fontSize: 14, color: 'var(--amber, #fbbf24)', lineHeight: 1.5 }}>{p}</div>
            ))}
            {amount.trim() && problems.length === 0 && (
              <div style={{ marginTop: 6, fontSize: 14, color: 'var(--green, #10b981)' }}>
                That meets Ignite’s minimum for this route.
              </div>
            )}
          </div>

          {/* Sending it from here. The button is only offered for a route
              this wallet can actually sign, and never without the
              confirmation below it. */}
          {!result && (sendProblems.length === 0 ? (
            confirming ? (
              <div style={{
                marginTop: 12, padding: '10px 12px', borderRadius: 10,
                background: 'var(--bg-elevated)', border: '1px solid var(--amber, #fbbf24)',
                fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5,
              }}>
                <strong style={{ color: 'var(--text-primary)' }}>
                  Send {amount.trim()} {target.symbol} to Ignite on {support?.name ?? target.chain}?
                </strong>
                <div style={{ marginTop: 6, wordBreak: 'break-all' }}>
                  To <span style={{ fontFamily: 'var(--font-mono, monospace)', color: 'var(--text-primary)' }}>{target.escrowAddress}</span>
                  {' '}— Ignite’s escrow, not an address of yours.
                </div>
                <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                  From{' '}
                  <span style={{ color: 'var(--text-primary)' }}>this wallet’s active account</span>
                  {' '}— Ignite credits the account that sends, so this must be the account you sign in with.
                </div>
                <div style={{ marginTop: 4 }}>
                  This leaves self-custody. Once it arrives, only Ignite can move it, and the wallet
                  cannot withdraw it: {IGNITE_WITHDRAWALS_UNSUPPORTED}
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ flex: 1 }}
                    disabled={busy}
                    onClick={() => { void send(target, amount.trim()); }}
                  >{busy ? 'Sending…' : 'Send deposit'}</button>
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
                style={{ marginTop: 12, width: '100%' }}
                onClick={() => setConfirming(true)}
              >Send {amount.trim()} {target.symbol} from this wallet</button>
            )
          ) : (
            amount.trim() !== '' && sendBlockers.length > 0 && (
              <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {sendBlockers[0]}
              </div>
            )
          ))}

          {sendError && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--red, #f87171)', lineHeight: 1.5 }}>{sendError}</div>
          )}

          {result && (
            <div style={{
              marginTop: 12, padding: '10px 12px', borderRadius: 10,
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5,
            }}>
              <strong style={{ color: 'var(--text-primary)' }}>
                Deposit sent.
              </strong>
              <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                {result.explorerUrl
                  ? <a href={result.explorerUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--blue, #3b7af7)' }}>{result.hash}</a>
                  : result.hash}
              </div>
              <div style={{ marginTop: 4 }}>
                Ignite credits it after {target.confirmations} confirmations. It will appear in your
                Ignite balance, not in this wallet.
              </div>
            </div>
          )}

          <div style={{
            marginTop: 12, padding: '10px 12px', borderRadius: 10,
            background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.5,
          }}>
            <strong style={{ color: 'var(--text-primary)' }}>Send it yourself, from the Send screen.</strong>
            <div style={{ marginTop: 4 }}>
              The wallet does not send deposits for you: this address belongs to Ignite, and once
              funds arrive they are in Ignite’s custody, not yours. Send {target.symbol} on{' '}
              {target.chain} and nothing else — another asset, or the right asset on another chain,
              is lost.
            </div>
            <div style={{ marginTop: 4 }}>{IGNITE_WITHDRAWALS_UNSUPPORTED}</div>
          </div>
        </>
      )}
    </div>
  );
}
