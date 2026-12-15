import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b58encode, concat, pk, utf8 } from "./bytes.js";

const MARKER = utf8("ProgramDerivedAddress");

function onCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes, true);
    return true;
  } catch {
    return false;
  }
}

const cache = new Map<string, string>();

/** Program derived address: the first bump from 255 down whose hash is off the ed25519 curve. */
export function pda(seeds: (Uint8Array | string)[], program: string): string {
  const s = seeds.map((x) => (typeof x === "string" ? utf8(x) : x));
  const key = program + ":" + s.map((x) => b58encode(x)).join(",");
  const hit = cache.get(key);
  if (hit) return hit;
  const prog = pk(program);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat(...s, [bump], prog, MARKER));
    if (!onCurve(h)) {
      const out = b58encode(h);
      cache.set(key, out);
      return out;
    }
  }
  throw new Error("no program address found");
}
