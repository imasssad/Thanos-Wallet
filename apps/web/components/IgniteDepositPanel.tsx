'use client';
/**
 * Putting funds into Ignite.
 *
 * Ignite takes deposits as plain on-chain transfers to an escrow address it
 * owns — there is no deposit call to make — so this screen's whole job is to
 * name the right address, chain, token and minimum, and to refuse where the
 * published rail does not describe a transfer anyone could actually make.
 *
 * It can also send the deposit, which is the only place in this work where
 * the wallet moves funds to an address that came from a remote config. That
 * path is deliberately narrow: only a route Ignite described completely, on
 * a chain this wallet can sign for, above the published minimum, and only
 * after a confirmation step showing the address, the chain and the account
 * being credited. The refusals live in lib/ignite-deposit-send.ts.
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  IGNITE_WITHDRAWALS_UNSUPPORTED, depositAmountProblems, depositChainNote, preferredDepositChain,
  depositableSymbols, useDepositRoutes, useIgniteEscrow,
} from '../lib/ignite-escrow';
import {
  chainSupport, depositSendProblems, useDepositSend, useSenderAddress,
} from '../lib/ignite-deposit-send';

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
        color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 11, padding: '3px 8px',
      }}
    >{done ? 'Copied' : 'Copy'}</button>
  );
}

export function IgniteDepositPanel({ initialSymbol, marketChainId }: {
  initialSymbol?: string;
  /** The chain the market being traded settles on, offered first. */
  marketChainId?: number | null;
}) {
  const { loading, config, error } = useIgniteEscrow(true);
  const symbols = useMemo(() => depositableSymbols(config), [config]);
  const [symbol, setSymbol] = useState(initialSymbol?.toUpperCase() ?? 'USDC');
  const { rails, answerFor } = useDepositRoutes(config, symbol);
  const [chainId, setChainId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  const [confirming, setConfirming] = useState(false);
  const sender = useSenderAddress();
  const { busy, error: sendError, result, confirmed, send, reset } = useDepositSend();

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
    setChainId(preferredDepositChain(rails, id => answerFor(id).ok, marketChainId));
  }, [rails, answerFor]);

  if (loading) {
    return <div style={{ padding: '14px 4px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12 }}>Loading Ignite’s deposit routes…</div>;
  }
  if (error || !config) {
    return (
      <div style={{ padding: '14px 4px', color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.5 }}>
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
        <select
          className="field-input"
          aria-label="Asset to deposit"
          value={symbol}
          onChange={e => setSymbol(e.target.value)}
          style={{ flex: '0 0 120px', fontWeight: 700 }}
        >
          {symbols.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select
          className="field-input"
          aria-label="Chain to deposit on"
          value={chainId ?? ''}
          onChange={e => setChainId(Number(e.target.value))}
          style={{ flex: 1 }}
        >
          {rails.map(r => (
            <option key={r.chainId} value={r.chainId}>
              {r.chain} {answerFor(r.chainId).ok ? '' : '— unavailable'}
            </option>
          ))}
        </select>
      </div>

      {rails.length === 0 && (
        <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
          Ignite is not taking {symbol} deposits on any chain right now.
        </div>
      )}

      {answer && !answer.ok && (
        <div style={{
          marginTop: 10, padding: '10px 12px', borderRadius: 10, fontSize: 12, lineHeight: 1.5,
          background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.3)',
          color: 'var(--text-secondary)',
        }}>
          <strong style={{ color: 'var(--amber, #fbbf24)' }}>Can’t set this deposit up.</strong>
          <div style={{ marginTop: 4 }}>{answer.refusal.reason}</div>
          {/* Also for a HELD route: the hazard is the same, and worse
              while the route is shut — someone sending to the escrow
              address by hand gets nothing back. */}
          {(answer.refusal.code === 'NO_TOKEN_ADDRESS' || answer.refusal.code === 'HELD') && (
            <div style={{ marginTop: 4 }}>Don’t send it by hand — nothing refunds a deposit the venue can’t match.</div>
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

          {/* The one chain-specific rule: Ignite never merges LAX across
              chains, and a market only spends LAX from its own. */}
          {depositChainNote(target) && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--amber, #fbbf24)', lineHeight: 1.5 }}>
              {depositChainNote(target)}
            </div>
          )}

          <div style={{ marginTop: 10 }}>
            <label className="field-label">Check an amount</label>
            <input
              className="field-input"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              type="number"
              min="0"
              placeholder="0.00"
              aria-label={`Amount of ${target.symbol} to deposit`}
              style={{ width: '100%' }}
            />
            {problems.map(p => (
              <div key={p} style={{ marginTop: 6, fontSize: 12, color: 'var(--amber, #fbbf24)', lineHeight: 1.5 }}>{p}</div>
            ))}
            {amount.trim() && problems.length === 0 && (
              <div style={{ marginTop: 6, fontSize: 12, color: 'var(--green, #10b981)' }}>
                Meets Ignite’s minimum.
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
                  {' '}— Ignite’s escrow, not yours.
                </div>
                <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                  From{' '}
                  <span style={{ fontFamily: 'var(--font-mono, monospace)', color: 'var(--text-primary)' }}>
                    {sender ?? 'this wallet’s active account'}
                  </span>
                  {' '}— Ignite credits the sender, so sign in with this one.
                </div>
                <div style={{ marginTop: 4 }}>
                  This leaves self-custody — only Ignite can move it afterwards, and the wallet
                  can’t withdraw it.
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
              <strong style={{ color: confirmed ? 'var(--green, #10b981)' : 'var(--text-primary)' }}>
                {confirmed ? 'Deposit sent and confirmed on-chain.' : 'Deposit sent.'}
              </strong>
              <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                {result.explorerUrl
                  ? <a href={result.explorerUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--blue, #3b7af7)' }}>{result.hash}</a>
                  : result.hash}
              </div>
              <div style={{ marginTop: 4 }}>
                Credited after {target.confirmations} confirmations, into your Ignite balance.
              </div>
            </div>
          )}

          <div style={{
            marginTop: 12, padding: '10px 12px', borderRadius: 10,
            background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5,
          }}>
            <strong style={{ color: 'var(--text-primary)' }}>Send {target.symbol} on {target.chain} and nothing else.</strong>
            <div style={{ marginTop: 4 }}>
              Another asset, or another chain, is lost. Arriving funds are in Ignite’s custody.
            </div>
            <div style={{ marginTop: 4 }}>{IGNITE_WITHDRAWALS_UNSUPPORTED}</div>
          </div>
        </>
      )}
    </div>
  );
}
