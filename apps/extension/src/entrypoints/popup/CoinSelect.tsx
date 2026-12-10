/**
 * The popup's own dropdown.
 *
 * A native <select> cannot draw anything but text in its options — the OS
 * renders them — so every picker that wants a token logo beside a ticker has
 * to be built. This is the extension's counterpart to the desktop build's
 * CoinSelect, with the same value/onChange contract as the <select> it
 * replaces, so callers swap one for the other without further change.
 *
 * Keyboard and screen readers are part of the contract, not an extra: the
 * native control gave them for free and a custom one has to earn them back.
 * Arrow keys move through the list, Enter and Space choose, Escape closes
 * and returns focus to the trigger, and the list is a real listbox with the
 * active option marked.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TokenAvatar } from './TokenAvatar';

export interface CoinSelectItem {
  readonly value: string;
  readonly label: string;
  /** Ticker for the icon. Omitted for rows that are not an asset. */
  readonly sym?: string;
  readonly color?: string;
  /** Second line, e.g. a chain name or why a row cannot be used. */
  readonly sub?: string;
  readonly disabled?: boolean;
}

export function CoinSelect({ items, value, onChange, ariaLabel, placeholder, disabled, style }: {
  items: readonly CoinSelectItem[];
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  /** Whole control off, e.g. while a transfer is in flight. */
  disabled?: boolean;
  style?: React.CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useMemo(() => `coin-select-${Math.random().toString(36).slice(2, 9)}`, []);

  const selected = items.find(i => i.value === value) ?? null;
  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }, []);

  // Close on a click anywhere else, the same way a native menu would.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // Opening lands on the current value, not the top of the list.
  useEffect(() => {
    if (!open) return;
    const i = items.findIndex(x => x.value === value);
    setActive(i >= 0 ? i : 0);
  }, [open, items, value]);

  const choose = (item: CoinSelectItem) => {
    if (item.disabled) return;
    onChange(item.value);
    close();
  };

  const move = (delta: number) => {
    if (!items.length) return;
    let next = active;
    // Step over disabled rows rather than landing on something unusable.
    for (let n = 0; n < items.length; n++) {
      next = (next + delta + items.length) % items.length;
      if (!items[next].disabled) break;
    }
    setActive(next);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp':   e.preventDefault(); move(-1); break;
      case 'Home':      e.preventDefault(); setActive(0); break;
      case 'End':       e.preventDefault(); setActive(items.length - 1); break;
      case 'Enter':
      case ' ':         e.preventDefault(); if (items[active]) choose(items[active]); break;
      case 'Escape':    e.preventDefault(); close(); break;
      case 'Tab':       setOpen(false); break;
      default: break;
    }
  };

  return (
    <div className="coin-select" ref={root} style={style} onKeyDown={onKeyDown}>
      <button
        type="button"
        ref={trigger}
        className="coin-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => setOpen(o => !o)}
      >
        {selected ? (
          <>
            {selected.sym && <TokenAvatar sym={selected.sym} color={selected.color ?? 'var(--blue, #3b7af7)'} className="coin-select-avatar"/>}
            <span className="coin-select-text">
              <span className="coin-select-sym">{selected.label}</span>
              {selected.sub && <span className="coin-select-sub">{selected.sub}</span>}
            </span>
          </>
        ) : (
          <span className="coin-select-sym coin-select-placeholder">{placeholder ?? 'Select'}</span>
        )}
        <span className="coin-select-caret" aria-hidden="true">▾</span>
      </button>

      {open && !disabled && (
        <div className="coin-select-pop" role="listbox" id={listId} aria-label={ariaLabel} tabIndex={-1}>
          {items.length === 0 && <div className="coin-select-empty">Nothing to choose</div>}
          {items.map((item, i) => (
            <button
              type="button"
              key={item.value}
              role="option"
              aria-selected={item.value === value}
              aria-disabled={item.disabled || undefined}
              className={[
                'coin-select-row',
                item.value === value ? 'selected' : '',
                i === active ? 'active' : '',
                item.disabled ? 'disabled' : '',
              ].filter(Boolean).join(' ')}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(item)}
            >
              {item.sym && <TokenAvatar sym={item.sym} color={item.color ?? 'var(--blue, #3b7af7)'} className="coin-select-avatar"/>}
              <span className="coin-select-text">
                <span className="coin-select-sym">{item.label}</span>
                {item.sub && <span className="coin-select-sub">{item.sub}</span>}
              </span>
              {item.value === value && <span className="coin-select-tick" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
