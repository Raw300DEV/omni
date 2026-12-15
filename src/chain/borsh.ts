// Anchor/borsh decoder driven by the trimmed public pump IDL (idl.gen.json). Tolerant of older,
// shorter account layouts: a struct that runs out of bytes returns the fields decoded so far.
import { b58decode, b58encode, eq, hex, unhex } from "./bytes.js";
import idl from "./idl.gen.json" with { type: "json" };

type Ty = string | { vec?: Ty; option?: Ty; array?: [Ty, number]; defined?: { name: string } };
interface TypeDef {
  kind: string;
  fields?: { name: string; type: Ty }[];
  variants?: { name: string }[];
}
export type Decoded = Record<string, any>;

const TYPES = idl.types as unknown as Record<string, TypeDef>;
const ACCOUNTS = idl.accounts as Record<string, string>;
const EVENTS = idl.events as Record<string, string>;
export const EVENT_IX_TAG = unhex("e445a52e51cb9a1d"); // sha256("anchor:event")[:8]

class Short extends Error {}

function val(ty: Ty, b: Uint8Array, o: number): [any, number] {
  const need = (n: number) => {
    if (o + n > b.length) throw new Short();
  };
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (typeof ty === "string") {
    switch (ty) {
      case "u8":
        need(1);
        return [b[o], o + 1];
      case "i8":
        need(1);
        return [dv.getInt8(o), o + 1];
      case "bool":
        need(1);
        return [b[o] === 1, o + 1];
      case "u16":
        need(2);
        return [dv.getUint16(o, true), o + 2];
      case "u32":
        need(4);
        return [dv.getUint32(o, true), o + 4];
      case "i32":
        need(4);
        return [dv.getInt32(o, true), o + 4];
      case "u64":
        need(8);
        return [dv.getBigUint64(o, true), o + 8];
      case "i64":
        need(8);
        return [dv.getBigInt64(o, true), o + 8];
      case "u128":
        need(16);
        return [dv.getBigUint64(o, true) | (dv.getBigUint64(o + 8, true) << 64n), o + 16];
      case "pubkey":
        need(32);
        return [b58encode(b.subarray(o, o + 32)), o + 32];
      case "string":
      case "bytes": {
        need(4);
        const n = dv.getUint32(o, true);
        o += 4;
        need(n);
        const raw = b.subarray(o, o + n);
        return [ty === "string" ? new TextDecoder().decode(raw) : hex(raw), o + n];
      }
    }
    throw new Error("unsupported type " + ty);
  }
  if (ty.vec) {
    need(4);
    const n = dv.getUint32(o, true);
    o += 4;
    if (n > 10_000) throw new Short();
    const arr = [];
    for (let i = 0; i < n; i++) {
      const [v, o2] = val(ty.vec, b, o);
      arr.push(v);
      o = o2;
    }
    return [arr, o];
  }
  if (ty.option) {
    need(1);
    return b[o] ? val(ty.option, b, o + 1) : [null, o + 1];
  }
  if (ty.array) {
    const arr = [];
    for (let i = 0; i < ty.array[1]; i++) {
      const [v, o2] = val(ty.array[0], b, o);
      arr.push(v);
      o = o2;
    }
    return [arr, o];
  }
  if (ty.defined) {
    const t = TYPES[ty.defined.name];
    if (!t) throw new Error("unknown type " + ty.defined.name);
    if (t.kind === "enum") {
      need(1);
      return [t.variants?.[b[o]!]?.name ?? null, o + 1];
    }
    const out: Decoded = {};
    for (const f of t.fields ?? []) {
      const [v, o2] = val(f.type, b, o);
      out[f.name] = v;
      o = o2;
    }
    return [out, o];
  }
  throw new Error("unsupported type");
}

export function decodeStruct(name: string, b: Uint8Array, o = 0): Decoded {
  const t = TYPES[name];
  if (!t || t.kind !== "struct") throw new Error("not a struct: " + name);
  const out: Decoded = {};
  for (const f of t.fields ?? []) {
    try {
      const [v, o2] = val(f.type, b, o);
      out[f.name] = v;
      o = o2;
    } catch (e) {
      if (e instanceof Short) {
        out._truncated = true;
        break;
      }
      throw e;
    }
  }
  return out;
}

/** Decode a pump account by its 8-byte discriminator. Returns null for anything unknown. */
export function decodeAccount(data: Uint8Array): { name: string; value: Decoded } | null {
  if (data.length < 8) return null;
  const name = ACCOUNTS[hex(data.subarray(0, 8))];
  return name ? { name, value: decodeStruct(name, data, 8) } : null;
}

/** Decode an Anchor emit_cpi inner instruction (base58 data) of the pump program. */
export function decodeEventIx(dataB58: string): { event: string; value: Decoded } | null {
  let b: Uint8Array;
  try {
    b = b58decode(dataB58);
  } catch {
    return null;
  }
  if (b.length < 16 || !eq(b.subarray(0, 8), EVENT_IX_TAG)) return null;
  const event = EVENTS[hex(b.subarray(8, 16))];
  return event ? { event, value: decodeStruct(event, b, 16) } : null;
}
