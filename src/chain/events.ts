// Trades read from chain. A pump trade emits a TradeEvent as a self-CPI of the pump program
// (Anchor emit_cpi); only the program itself can make that call, so an inner instruction of the
// pump program carrying the event tag in a transaction that succeeded is authentic. "Program data:"
// log lines are NOT used: any program can print one.
import { decodeEventIx } from "./borsh.js";
import * as P from "./pump.js";

export interface Trade {
  signature: string;
  /** Position of this event inside its transaction (a transaction can trade more than once). */
  index: number;
  slot: number;
  /** Unix seconds, from the event itself (the program's clock). */
  time: number;
  mint: string;
  user: string;
  isBuy: boolean;
  /** Lamports that went into (buy) or came out of (sell) the curve, before fees. */
  sol: bigint;
  /** Raw token units (6 decimals) that changed hands. */
  tokens: bigint;
  /** Protocol, creator and holder fees charged on top (buy) or taken out (sell), in lamports. */
  fee: bigint;
  /** Curve reserves right after this trade. */
  vQuote: bigint;
  vToken: bigint;
  rQuote: bigint;
  rToken: bigint;
}

const big = (v: unknown): bigint => (typeof v === "bigint" ? v : 0n);
const SOL_QUOTES = new Set([P.SYSTEM, P.WSOL]);

/** One decoded TradeEvent -> a Trade, or null if it is not a sane SOL-pair trade of `mint`. */
function toTrade(v: Record<string, any>, signature: string, index: number, slot: number, blockTime: number | null, mint?: string): Trade | null {
  if (typeof v.mint !== "string" || typeof v.user !== "string" || typeof v.is_buy !== "boolean") return null;
  if (mint && v.mint !== mint) return null;
  // Newer events carry quote_* fields; for a SOL pair they repeat the sol_* ones. Other quotes are not charted.
  if (typeof v.quote_mint === "string" && !SOL_QUOTES.has(v.quote_mint)) return null;
  const vQuote = big(v.virtual_quote_reserves) || big(v.virtual_sol_reserves);
  const vToken = big(v.virtual_token_reserves);
  const sol = big(v.quote_amount) || big(v.sol_amount);
  const tokens = big(v.token_amount);
  if (vQuote <= 0n || vToken <= 0n || tokens <= 0n) return null;
  const ts = typeof v.timestamp === "bigint" ? Number(v.timestamp) : 0;
  const time = ts > 1_500_000_000 && ts < 4_000_000_000 ? ts : (blockTime ?? 0);
  if (!time) return null;
  return {
    signature,
    index,
    slot,
    time,
    mint: v.mint,
    user: v.user,
    isBuy: v.is_buy,
    sol,
    tokens,
    fee: big(v.fee) + big(v.creator_fee) + big(v.holder_rewards) + big(v.cashback),
    vQuote,
    vToken,
    rQuote: big(v.real_quote_reserves) || big(v.real_sol_reserves),
    rToken: big(v.real_token_reserves),
  };
}

/** Every pump trade in one getTransaction("json") result, in execution order. Failed
 * transactions and anything that does not decode give an empty list; this never throws. */
export function tradesFromTx(tx: any, signature: string, mint?: string): Trade[] {
  const out: Trade[] = [];
  try {
    const msg = tx?.transaction?.message;
    const meta = tx?.meta;
    if (!msg || !meta || meta.err) return out;
    const loaded = meta.loadedAddresses ?? {};
    const keys: unknown[] = [...(msg.accountKeys ?? []), ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
    const groups: any[] = [...(meta.innerInstructions ?? [])].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
    for (const grp of groups) {
      for (const ix of grp?.instructions ?? []) {
        if (keys[ix?.programIdIndex] !== P.PUMP || typeof ix.data !== "string" || ix.data.length < 60 || ix.data.length > 2000) continue;
        const e = decodeEventIx(ix.data);
        if (!e || e.event !== "TradeEvent") continue;
        const t = toTrade(e.value, signature, out.length, Number(tx.slot) || 0, typeof tx.blockTime === "number" ? tx.blockTime : null, mint);
        if (t) out.push(t);
      }
    }
  } catch {
    return [];
  }
  return out;
}

/** SOL per whole token (6 decimals) at the given reserves. */
export function priceAt(vQuote: bigint, vToken: bigint): number {
  return vToken > 0n && vQuote > 0n ? Number(vQuote) / 1e9 / (Number(vToken) / 1e6) : 0;
}

export const priceAfter = (t: Trade): number => priceAt(t.vQuote, t.vToken);

/** The price just before the trade, from the trade's own numbers: no neighbour needed. */
export function priceBefore(t: Trade): number {
  const p = t.isBuy ? priceAt(t.vQuote - t.sol, t.vToken + t.tokens) : priceAt(t.vQuote + t.sol, t.vToken - t.tokens);
  return p > 0 ? p : priceAfter(t);
}

/** True when b follows a directly on the curve (no trade in between is missing). */
export function follows(a: Trade, b: Trade): boolean {
  return b.isBuy ? b.vQuote - b.sol === a.vQuote && b.vToken + b.tokens === a.vToken : b.vQuote + b.sol === a.vQuote && b.vToken - b.tokens === a.vToken;
}

// ---- storage form (sessionStorage / tests): bigints as decimal strings -----------------------------
type BigKeys = "sol" | "tokens" | "fee" | "vQuote" | "vToken" | "rQuote" | "rToken";
export type TradeJson = Omit<Trade, BigKeys> & Record<BigKeys, string>;

export function tradeToJson(t: Trade): TradeJson {
  return { ...t, sol: String(t.sol), tokens: String(t.tokens), fee: String(t.fee), vQuote: String(t.vQuote), vToken: String(t.vToken), rQuote: String(t.rQuote), rToken: String(t.rToken) };
}

/** Parse a stored trade. Returns null for anything malformed (storage is untrusted input). */
export function tradeFromJson(j: any): Trade | null {
  try {
    if (!j || typeof j.signature !== "string" || typeof j.user !== "string" || typeof j.mint !== "string" || typeof j.isBuy !== "boolean") return null;
    const n = (k: BigKeys): bigint => {
      if (typeof j[k] !== "string" || !/^\d{1,30}$/.test(j[k])) throw new Error("bad");
      return BigInt(j[k]);
    };
    const t: Trade = { signature: j.signature, index: Number(j.index) | 0, slot: Number(j.slot) || 0, time: Number(j.time), mint: j.mint, user: j.user, isBuy: j.isBuy, sol: n("sol"), tokens: n("tokens"), fee: n("fee"), vQuote: n("vQuote"), vToken: n("vToken"), rQuote: n("rQuote"), rToken: n("rToken") };
    return Number.isFinite(t.time) && t.time > 0 && t.vToken > 0n && t.vQuote > 0n ? t : null;
  } catch {
    return null;
  }
}
