// Solana transaction wire formats: build and parse. Pure: no network, no keys, no DOM.
//
//   v1      0x81 | header(3) | config mask u32 | blockhash(32) | n_ix u8 | n_keys u8 | keys
//           | config values (u32 each) | ix headers | ix payloads | signatures   (SIMD-0385)
//   v0      shortvec sigs | 0x80 | header(3) | shortvec keys | blockhash | shortvec ixs | shortvec lookups
//   legacy  shortvec sigs | header(3) | shortvec keys | blockhash | shortvec ixs
//
// Signatures cover the message: for v1 every byte before the signatures, for v0/legacy every
// byte after them.
import { b58decode, b58encode, cmp, concat, eq, pk, u16le, u32le } from "./bytes.js";

export interface Meta {
  pubkey: string;
  signer: boolean;
  writable: boolean;
}

export interface Ix {
  program: string;
  accounts: Meta[];
  data: Uint8Array;
}

export interface CompiledIx {
  programIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
}

export interface Compiled {
  header: [number, number, number];
  keys: string[];
  ixs: CompiledIx[];
}

export type TxVersion = 1 | 0 | "legacy";

export interface V1Config {
  priorityLamports: bigint;
  cuLimit: number;
  loadedDataLimit: number;
}

export const V1_PREFIX = 0x81;
export const V1_MAX_BYTES = 4096;
export const LEGACY_MAX_BYTES = 1232;
export const LOADED_DATA_LIMIT = 64 * 1024 * 1024;
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

/** Account order as the Solana SDK compiles it: payer, then writable signers, read-only signers,
 * writable non-signers, read-only non-signers, each group sorted by key bytes. */
export function compile(payer: string, ixs: Ix[]): Compiled {
  const metas = new Map<string, { signer: boolean; writable: boolean; bytes: Uint8Array }>();
  const touch = (pubkey: string, signer: boolean, writable: boolean) => {
    const m = metas.get(pubkey);
    if (m) {
      m.signer ||= signer;
      m.writable ||= writable;
    } else metas.set(pubkey, { signer, writable, bytes: pk(pubkey) });
  };
  touch(payer, true, true);
  for (const ix of ixs) {
    touch(ix.program, false, false);
    for (const a of ix.accounts) touch(a.pubkey, a.signer, a.writable);
  }
  const rest = [...metas.entries()].filter(([k]) => k !== payer).sort((a, b) => cmp(a[1].bytes, b[1].bytes));
  const group = (signer: boolean, writable: boolean) =>
    rest.filter(([, m]) => m.signer === signer && m.writable === writable).map(([k]) => k);
  const ws = group(true, true);
  const rs = group(true, false);
  const wn = group(false, true);
  const rn = group(false, false);
  const keys = [payer, ...ws, ...rs, ...wn, ...rn];
  if (keys.length > 255 || ixs.length > 255) throw new Error("too many keys or instructions");
  const index = new Map(keys.map((k, i) => [k, i]));
  return {
    header: [1 + ws.length + rs.length, rs.length, rn.length],
    keys,
    ixs: ixs.map((ix) => ({
      programIndex: index.get(ix.program)!,
      accountIndexes: ix.accounts.map((a) => index.get(a.pubkey)!),
      data: ix.data,
    })),
  };
}

function shortvec(n: number): Uint8Array {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (n === 0) {
      out.push(b);
      return Uint8Array.from(out);
    }
    out.push(b | 0x80);
  }
}

export function messageV1(c: Compiled, blockhash: string, cfg: V1Config): Uint8Array {
  const prio = cfg.priorityLamports;
  return concat(
    [V1_PREFIX, ...c.header],
    u32le(0b1111),
    pk(blockhash),
    [c.ixs.length, c.keys.length],
    ...c.keys.map(pk),
    u32le(Number(prio & 0xffffffffn)),
    u32le(Number(prio >> 32n)),
    u32le(cfg.cuLimit),
    u32le(cfg.loadedDataLimit),
    ...c.ixs.map((ix) => concat([ix.programIndex, ix.accountIndexes.length], u16le(ix.data.length))),
    ...c.ixs.map((ix) => concat(ix.accountIndexes, ix.data)),
  );
}

export function messageV0(c: Compiled, blockhash: string): Uint8Array {
  return concat(
    [0x80, ...c.header],
    shortvec(c.keys.length),
    ...c.keys.map(pk),
    pk(blockhash),
    shortvec(c.ixs.length),
    ...c.ixs.map((ix) =>
      concat([ix.programIndex], shortvec(ix.accountIndexes.length), ix.accountIndexes, shortvec(ix.data.length), ix.data),
    ),
    [0],
  );
}

/** Wire bytes from a message and its signatures (64 zero bytes for a signature not made yet). */
export function wire(message: Uint8Array, sigs: Uint8Array[]): Uint8Array {
  if (message[0] === V1_PREFIX) return concat(message, ...sigs);
  return concat(shortvec(sigs.length), ...sigs, message);
}

export const emptySigs = (n: number): Uint8Array[] => Array.from({ length: n }, () => new Uint8Array(64));

// ---- ComputeBudget (v0 / legacy only; a v1 transaction carries these in its header) -----------
export function cuLimitIx(units: number): Ix {
  return { program: COMPUTE_BUDGET, accounts: [], data: concat([2], u32le(units)) };
}

export function cuPriceIx(microLamports: bigint): Ix {
  const d = new Uint8Array(9);
  d[0] = 3;
  new DataView(d.buffer).setBigUint64(1, microLamports, true);
  return { program: COMPUTE_BUDGET, accounts: [], data: d };
}

/** micro-lamports per compute unit that makes the total priority fee at most `lamports`. */
export function microPrice(lamports: bigint, cuLimit: number): bigint {
  return (lamports * 1_000_000n) / BigInt(cuLimit);
}

// ---- parse ---------------------------------------------------------------------------------------
export interface ParsedTx {
  version: TxVersion;
  header: [number, number, number];
  keys: string[];
  blockhash: string;
  ixs: Ix[];
  /** v1 only. `mask` is the raw config mask; heap is bit 4. */
  config: (V1Config & { mask: number; heapSize: number }) | null;
  lookups: number;
  sigs: Uint8Array[];
  message: Uint8Array;
}

class Reader {
  o = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.o + n > this.b.length) throw new Error("transaction is truncated");
    const out = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return out;
  }
  u8(): number {
    return this.take(1)[0]!;
  }
  u16(): number {
    const b = this.take(2);
    return b[0]! | (b[1]! << 8);
  }
  u32(): number {
    const b = this.take(4);
    return (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0;
  }
  short(): number {
    let n = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const b = this.u8();
      n |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return n;
    }
    throw new Error("bad length prefix");
  }
}

function resolve(header: [number, number, number], keys: string[], raw: CompiledIx[]): Ix[] {
  const [nSig, roSig, roUnsig] = header;
  if (nSig < 1 || nSig > keys.length || roSig >= nSig || roUnsig > keys.length - nSig) throw new Error("bad header");
  const meta = (i: number): Meta => {
    const pubkey = keys[i];
    if (pubkey === undefined) throw new Error("account index out of range");
    return { pubkey, signer: i < nSig, writable: i < nSig - roSig || (i >= nSig && i < keys.length - roUnsig) };
  };
  return raw.map((ix) => ({
    program: meta(ix.programIndex).pubkey,
    accounts: ix.accountIndexes.map(meta),
    data: ix.data,
  }));
}

/** Parse wire bytes of any supported version. Throws on trailing bytes or a malformed layout. */
export function parseTx(bytes: Uint8Array): ParsedTx {
  if (bytes.length === 0) throw new Error("empty transaction");
  if (bytes[0] === V1_PREFIX) return parseV1(bytes);
  const r = new Reader(bytes);
  const nSigs = r.short();
  const sigs = Array.from({ length: nSigs }, () => r.take(64).slice());
  const msgStart = r.o;
  let version: TxVersion = "legacy";
  if (bytes[r.o]! & 0x80) {
    const v = r.u8() & 0x7f;
    if (v !== 0) throw new Error(`unsupported transaction version ${v}`);
    version = 0;
  }
  const header: [number, number, number] = [r.u8(), r.u8(), r.u8()];
  const nKeys = r.short();
  const keys = Array.from({ length: nKeys }, () => b58encode(r.take(32)));
  const blockhash = b58encode(r.take(32));
  const nIx = r.short();
  const raw: CompiledIx[] = [];
  for (let i = 0; i < nIx; i++) {
    const programIndex = r.u8();
    const accountIndexes = [...r.take(r.short())];
    const data = r.take(r.short()).slice();
    raw.push({ programIndex, accountIndexes, data });
  }
  let lookups = 0;
  if (version === 0) {
    lookups = r.short();
    for (let i = 0; i < lookups; i++) {
      r.take(32);
      r.take(r.short());
      r.take(r.short());
    }
  }
  if (r.o !== bytes.length) throw new Error("trailing bytes after the transaction");
  if (nSigs !== header[0]) throw new Error("signature count does not match the header");
  // With lookups, account indexes can point past the static keys; callers that allow lookups must
  // not rely on `ixs` account resolution. This code never builds lookups and refuses them on verify.
  const ixs = lookups ? raw.map((ix) => ({ program: keys[ix.programIndex] ?? "", accounts: [], data: ix.data })) : resolve(header, keys, raw);
  return { version, header, keys, blockhash, ixs, config: null, lookups, sigs, message: bytes.slice(msgStart) };
}

function parseV1(bytes: Uint8Array): ParsedTx {
  if (bytes.length > V1_MAX_BYTES) throw new Error("v1 transaction over 4096 bytes");
  const r = new Reader(bytes);
  r.u8();
  const header: [number, number, number] = [r.u8(), r.u8(), r.u8()];
  const mask = r.u32();
  const blockhash = b58encode(r.take(32));
  const nIx = r.u8();
  const nKeys = r.u8();
  const keys = Array.from({ length: nKeys }, () => b58encode(r.take(32)));
  if (mask >>> 5) throw new Error("unknown v1 config bits");
  if ((mask & 1) !== ((mask >> 1) & 1)) throw new Error("v1 priority fee bits must be set together");
  let priorityLamports = 0n;
  let cuLimit = 0;
  let loadedDataLimit = 0;
  let heapSize = 0;
  if (mask & 1) priorityLamports = BigInt(r.u32()) | (BigInt(r.u32()) << 32n);
  if (mask & 4) cuLimit = r.u32();
  if (mask & 8) loadedDataLimit = r.u32();
  if (mask & 16) heapSize = r.u32();
  const heads = Array.from({ length: nIx }, () => ({ programIndex: r.u8(), nAccounts: r.u8(), dataLen: r.u16() }));
  const raw: CompiledIx[] = heads.map((h) => ({
    programIndex: h.programIndex,
    accountIndexes: [...r.take(h.nAccounts)],
    data: r.take(h.dataLen).slice(),
  }));
  const msgEnd = r.o;
  const sigs = Array.from({ length: header[0] }, () => r.take(64).slice());
  if (r.o !== bytes.length) throw new Error("trailing bytes after the transaction");
  return {
    version: 1,
    header,
    keys,
    blockhash,
    ixs: resolve(header, keys, raw),
    config: { mask, priorityLamports, cuLimit, loadedDataLimit, heapSize },
    lookups: 0,
    sigs,
    message: bytes.slice(0, msgEnd),
  };
}

export const signerKeys = (t: ParsedTx): string[] => t.keys.slice(0, t.header[0]);

export function ixEqual(a: Ix, b: Ix): boolean {
  return (
    a.program === b.program &&
    eq(a.data, b.data) &&
    a.accounts.length === b.accounts.length &&
    a.accounts.every((m, i) => {
      const n = b.accounts[i]!;
      return m.pubkey === n.pubkey && m.signer === n.signer && m.writable === n.writable;
    })
  );
}

export const isZeroSig = (s: Uint8Array): boolean => s.every((b) => b === 0);
export const sigString = (s: Uint8Array): string => b58encode(s);
export const sigBytes = (s: string): Uint8Array => b58decode(s);
