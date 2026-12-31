/**
 * Native Lithic on LITHO mainnet (chain 9005): the token entry, reading a
 * transaction to the gateway back into words for the signing screen, the send
 * builder and its gate, and confirming a transfer from the gateway's log.
 *
 * Expected values come from KaJ Labs' mainnet integration docs (2026-11-21) —
 * the worked `balance_of` calldata and the documented `transfer` selector —
 * not from running this code.
 */
import { describe, it, expect } from 'vitest';
import { id } from 'ethers';
import {
  LITHO_MAINNET_CHAIN_ID,
  MAKALU_CHAIN_ID,
  NATIVE_LAX_MAINNET,
  NATIVE_LITHIC_GATEWAY,
  confirmsNativeTransfer,
  decodeNativeCall,
  describeNativeCall,
  encodeLval,
  encodeNativeCall,
  encodeNativeTransfer,
  MAINNET_DGN,
  nativeLithicTokensFor,
  prepareNativeTransfer,
  type LvalInput,
  type NativeFetch,
} from '../clients/native-lithic.js';

const HOLDER = '0xc2C32EB0601E01BD3C9573bf2f865aeEcb38C73b';
const RECIPIENT = '0x5AaC0cf0AcF5927C8Bd4D18400350e020DE55F00';
const LAX = NATIVE_LAX_MAINNET.nativeTarget;

function gatewayLog(events: { contract: string; name: string; values: string }[]) {
  const json = JSON.stringify({ Events: events.map((e) => ({ contract: e.contract.toLowerCase(), name: e.name, values: e.values })) });
  let data = '0x';
  for (const byte of new TextEncoder().encode(json)) data += byte.toString(16).padStart(2, '0');
  return { address: NATIVE_LITHIC_GATEWAY, topics: [id('LithoNativeLab(bytes)')], data };
}

const transferValues = (from: string, to: string, amount: bigint) =>
  encodeLval([
    { type: 'address', value: from },
    { type: 'address', value: to },
    { type: 'u256', value: amount },
  ]);

/** The Makalu testnet LAX, no longer shipped (2026-12-04 — the client asked
 *  for the Lithic LAX only). A fixture for the cases that need a Lithic token
 *  from another chain, or one whose transfers were never authorised. */
const UNSHIPPED_MAKALU_LAX = {
  kind: 'LITHIC_FT',
  chainId: MAKALU_CHAIN_ID,
  nativeTarget: '0x5803af8a82a8ecfb6d6a3b3d64814807b59d09ed',
  gateway: NATIVE_LITHIC_GATEWAY,
  name: 'Lithosphere Algorithmic',
  symbol: 'LAX',
  decimals: 18,
  transferEnabled: false,
} as const;

describe('mainnet native LAX', () => {
  it('ships beside DGN on mainnet, each keyed by chain and target', () => {
    expect(NATIVE_LAX_MAINNET.chainId).toBe(9005);
    expect(NATIVE_LAX_MAINNET.nativeTarget).not.toBe(UNSHIPPED_MAKALU_LAX.nativeTarget);
    // Two now, and keyed by TARGET rather than symbol: that is what stops the EVM LAX on
    // Ethereum, or anything else borrowing a symbol, from resolving to a Lithic reader.
    expect(nativeLithicTokensFor(LITHO_MAINNET_CHAIN_ID)).toEqual([NATIVE_LAX_MAINNET, MAINNET_DGN]);
    expect(MAINNET_DGN.nativeTarget).not.toBe(NATIVE_LAX_MAINNET.nativeTarget);
    expect(MAINNET_DGN).toMatchObject({ kind: 'LITHIC_FT', chainId: 9005, symbol: 'DGN', decimals: 18 });
    // Makalu's LAX was removed: the testnet carries no Lithic token now.
    expect(nativeLithicTokensFor(MAKALU_CHAIN_ID)).toEqual([]);
    expect(nativeLithicTokensFor(1)).toEqual([]);
  });

  it('builds the mainnet balance_of calldata the vendor documents', () => {
    // 01_PROTOCOL_REFERENCE §2, the worked mainnet example.
    const data = encodeNativeCall(LAX, 'balance_of(address)', [{ type: 'address', value: HOLDER }]);
    expect(data.toLowerCase()).toBe(
      ('0xcf511cf7' +
        '00000000000000000000000029147bebb1c49c3a54aa464137611fe708886df3' +
        'b144adfb505c053e0d50877cc29fb830ff028d3498efa8f33757758d63bec35d' +
        '0000000000000000000000000000000000000000000000000000000000000060' +
        '0000000000000000000000000000000000000000000000000000000000000028' +
        '4c56414c01000104000000000000000000000000c2c32eb0601e01bd3c9573bf2f865aeecb38c73b' +
        '000000000000000000000000000000000000000000000000').toLowerCase(),
    );
  });
});

describe('reading a gateway transaction for the signing screen', () => {
  it('names a transfer, its amount and its recipient', () => {
    const data = encodeNativeCall(LAX, 'transfer(address,u256)', [
      { type: 'address', value: RECIPIENT },
      { type: 'u256', value: 25n * 10n ** 18n },
    ]);
    const call = decodeNativeCall(data, LITHO_MAINNET_CHAIN_ID);
    expect(call).not.toBeNull();
    expect(call!.signature).toBe('transfer(address,u256)');
    expect(call!.selector).toBe(id('transfer(address,u256)'));
    expect(call!.amount).toBe(25n * 10n ** 18n);
    expect(call!.recipient).toBe(RECIPIENT);
    expect(call!.token?.symbol).toBe('LAX');
    // What the user must read instead of "Contract interaction".
    expect(describeNativeCall(data, LITHO_MAINNET_CHAIN_ID)).toBe(`Send 25 LAX to ${RECIPIENT}`);
  });

  it('calls an allowance what it is', () => {
    const data = encodeNativeCall(LAX, 'approve(address,u256)', [
      { type: 'address', value: RECIPIENT },
      { type: 'u256', value: 10n ** 18n },
    ]);
    expect(describeNativeCall(data, LITHO_MAINNET_CHAIN_ID)).toBe(`Allow ${RECIPIENT} to spend 1 LAX`);
  });

  it('refuses to name a selector it does not know, rather than guessing', () => {
    const data = encodeNativeCall(LAX, 'sweep_everything(address)', [{ type: 'address', value: RECIPIENT }]);
    const call = decodeNativeCall(data, LITHO_MAINNET_CHAIN_ID);
    expect(call!.signature).toBeNull();
    expect(call!.amount).toBeNull();
    // A native selector is the full keccak, so the name cannot be recovered from it.
    expect(describeNativeCall(data, LITHO_MAINNET_CHAIN_ID)).toMatch(/^Unknown Lithic function 0x[0-9a-f]{8}…/);
  });

  it('returns null for calldata that is not a canonical gateway call', () => {
    const good = encodeNativeCall(LAX, 'transfer(address,u256)', [
      { type: 'address', value: RECIPIENT },
      { type: 'u256', value: 1n },
    ]);
    expect(decodeNativeCall(good + 'ff', LITHO_MAINNET_CHAIN_ID)).toBeNull(); // trailing bytes
    expect(decodeNativeCall('0xa9059cbb' + '00'.repeat(64))).toBeNull(); // an ERC-20 transfer
    expect(decodeNativeCall('0x')).toBeNull();
    expect(describeNativeCall('0x1234')).toBeNull();
  });

  it('shows base units when the Lithic contract is not a token it knows', () => {
    const unknown = '0x0d3A04E3956D2d912E45AD701faFD4F735737E02';
    const data = encodeNativeCall(unknown, 'transfer(address,u256)', [
      { type: 'address', value: RECIPIENT },
      { type: 'u256', value: 7n },
    ]);
    const described = describeNativeCall(data, LITHO_MAINNET_CHAIN_ID);
    expect(described).toContain('7 base units');
    expect(described).toContain(unknown);
  });
});

describe('sending', () => {
  it('is enabled for mainnet LAX, and refused for a token without an authorised path', () => {
    // Mainnet is on: the vendor documented the send workflow and the owner
    // authorised it. A token flagged otherwise must never build a transfer.
    expect(NATIVE_LAX_MAINNET.transferEnabled).toBe(true);
    expect(() => encodeNativeTransfer(UNSHIPPED_MAKALU_LAX, RECIPIENT, 1n)).toThrow(/not enabled/);
  });

  it('builds a gateway transaction with value 0', () => {
    // A Lithic call carrying LITHO fails and burns all the gas.
    const tx = encodeNativeTransfer(NATIVE_LAX_MAINNET, RECIPIENT, 25n * 10n ** 18n);
    expect(tx.to).toBe(NATIVE_LITHIC_GATEWAY);
    expect(tx.value).toBe('0x0');
    expect(decodeNativeCall(tx.data, LITHO_MAINNET_CHAIN_ID)!.amount).toBe(25n * 10n ** 18n);
  });

  it('refuses the zero recipient, which the token rejects with no reason given', () => {
    expect(() => encodeNativeTransfer(NATIVE_LAX_MAINNET, '0x' + '00'.repeat(20), 1n)).toThrow(/Nonzero recipient/);
  });

  it('keeps the name the chain reports, not the abbreviation in the docs', () => {
    expect(NATIVE_LAX_MAINNET.name).toBe('Lithosphere Algorithmic');
    expect(NATIVE_LAX_MAINNET.symbol).toBe('LAX');
  });
});

describe('confirming a transfer from the gateway log', () => {
  it('finds the Transfer event for this token and this pair', () => {
    const logs = [gatewayLog([{ contract: LAX, name: 'Transfer', values: transferValues(HOLDER, RECIPIENT, 5n) }])];
    expect(confirmsNativeTransfer(logs, NATIVE_LAX_MAINNET, HOLDER, RECIPIENT)).toBe(true);
    expect(confirmsNativeTransfer(logs, NATIVE_LAX_MAINNET, RECIPIENT, HOLDER)).toBe(false);
    expect(confirmsNativeTransfer(logs, UNSHIPPED_MAKALU_LAX, HOLDER, RECIPIENT)).toBe(false); // other chain's token
  });

  it('is false when the log says nothing about a transfer, since a failure emits no log at all', () => {
    expect(confirmsNativeTransfer([], NATIVE_LAX_MAINNET, HOLDER, RECIPIENT)).toBe(false);
    const other = [gatewayLog([{ contract: LAX, name: 'Approval', values: transferValues(HOLDER, RECIPIENT, 5n) }])];
    expect(confirmsNativeTransfer(other, NATIVE_LAX_MAINNET, HOLDER, RECIPIENT)).toBe(false);
  });

  it('ignores a log from anywhere but the gateway', () => {
    const forged = [{ ...gatewayLog([{ contract: LAX, name: 'Transfer', values: transferValues(HOLDER, RECIPIENT, 5n) }]), address: LAX }];
    expect(confirmsNativeTransfer(forged, NATIVE_LAX_MAINNET, HOLDER, RECIPIENT)).toBe(false);
  });
});

describe('preparing a mainnet send', () => {
  /** A fake RPC: answers chainId, the token reads, and the gas estimate. */
  function rpc(answers: {
    chainId?: number;
    balance?: bigint;
    paused?: boolean;
    frozen?: (who: string) => boolean;
    estimate?: bigint;
  } = {}) {
    const seen: { method: string; params: unknown[] }[] = [];
    const lval = (v: LvalInput) => {
      const inner = encodeLval([v]).slice(2);
      const length = (inner.length / 2).toString(16).padStart(64, '0');
      const pad = '0'.repeat((64 - (inner.length % 64)) % 64);
      return '0x' + (32).toString(16).padStart(64, '0') + length + inner + pad;
    };
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
      seen.push({ method, params });
      const reply = (result: string) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
      if (method === 'eth_chainId') return reply('0x' + (answers.chainId ?? 9005).toString(16));
      if (method === 'eth_estimateGas') return reply('0x' + (answers.estimate ?? 326_600n).toString(16));
      if (method === 'eth_call') {
        const call = (params[0] as { data: string }).data;
        const decoded = decodeNativeCall(call, 9005)!;
        if (decoded.signature === 'balance_of(address)') return reply(lval({ type: 'u256', value: answers.balance ?? 10n ** 21n }));
        if (decoded.signature === 'paused()') return reply(lval({ type: 'bool', value: answers.paused ?? false }));
        if (decoded.signature === 'is_frozen(address)') {
          const who = String(decoded.args[0]!.value);
          return reply(lval({ type: 'bool', value: answers.frozen ? answers.frozen(who) : false }));
        }
      }
      return { ok: false, status: 400, json: async () => ({ jsonrpc: '2.0', id, error: { message: 'unexpected' } }) };
    }) as unknown as NativeFetch;
    return { seen, options: { rpcUrl: 'https://rpc-mainnet.litho.ai', fetchImpl } };
  }

  it('builds a signable transaction with gas estimated for the real sender', async () => {
    const { seen, options } = rpc();
    const plan = await prepareNativeTransfer(NATIVE_LAX_MAINNET, HOLDER, RECIPIENT, 25n * 10n ** 18n, options);

    expect(plan.blockers).toEqual([]);
    expect(plan.tx.to).toBe(NATIVE_LITHIC_GATEWAY);
    expect(plan.tx.value).toBe('0x0'); // LITHO with a Lithic call burns all the gas
    expect(plan.estimatedGas).toBe(326_600n);
    expect(BigInt(plan.tx.gas)).toBe((326_600n * 12n) / 10n); // +20% margin, not a fixed limit
    expect(decodeNativeCall(plan.tx.data, 9005)!.amount).toBe(25n * 10n ** 18n);
    // Every read and the estimate carry the sender: without `from` the node refuses.
    for (const call of seen.filter((s) => s.method === 'eth_call' || s.method === 'eth_estimateGas')) {
      expect((call.params[0] as { from?: string }).from).toBe(HOLDER);
    }
  });

  it('reports why a transfer would fail, since the chain gives no reason', async () => {
    const { options } = rpc({ balance: 1n, paused: true, frozen: (who) => who === RECIPIENT });
    const plan = await prepareNativeTransfer(NATIVE_LAX_MAINNET, HOLDER, RECIPIENT, 10n ** 18n, options);

    expect(plan.blockers.join(' | ')).toMatch(/balance is/);
    expect(plan.blockers.join(' | ')).toMatch(/paused/);
    expect(plan.blockers.join(' | ')).toMatch(/recipient is frozen/);
  });

  it('refuses an RPC for another chain, so a mainnet balance cannot be spent on a testnet', async () => {
    const { options } = rpc({ chainId: 700777 });
    // The message names the network rather than only its number: "not chain
    // 9005" tells a user nothing, and this text reaches them.
    await expect(prepareNativeTransfer(NATIVE_LAX_MAINNET, HOLDER, RECIPIENT, 1n, options))
      .rejects.toThrow(/This RPC is not LITHO mainnet \(9005\)/);
  });

  it('still refuses a token whose sending is disabled, before any RPC call', async () => {
    const { seen, options } = rpc();
    await expect(prepareNativeTransfer(UNSHIPPED_MAKALU_LAX, HOLDER, RECIPIENT, 1n, options)).rejects.toThrow(/not enabled/);
    expect(seen).toEqual([]);
  });
});
