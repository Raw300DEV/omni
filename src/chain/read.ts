// Chain reads and simulation. Takes an `Rpc` function so the same code runs in the browser
// (through any JSON-RPC endpoint) and in tests (straight to an RPC endpoint). Never signs, never sends.
import { decodeAccount, decodeEventIx, type Decoded } from "./borsh.js";
import { b64decode, b64encode, readU64 } from "./bytes.js";
import idl from "./idl.gen.json" with { type: "json" };
import * as P from "./pump.js";
import { parseTx } from "./tx.js";

export type Rpc = (method: string, params: unknown[]) => Promise<any>;

export interface Account {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
}

function toAccount(v: any): Account | null {
  return v ? { lamports: BigInt(v.lamports), owner: v.owner, data: b64decode(v.data[0]) } : null;
}

export async function getAccounts(rpc: Rpc, addresses: string[]): Promise<(Account | null)[]> {
  const out: (Account | null)[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const r = await rpc("getMultipleAccounts", [addresses.slice(i, i + 100), { encoding: "base64", commitment: "confirmed" }]);
    for (const v of r?.value ?? []) out.push(toAccount(v));
  }
  return out;
}

export async function getAccount(rpc: Rpc, address: string): Promise<Account | null> {
  return (await getAccounts(rpc, [address]))[0] ?? null;
}

export async function getGlobal(rpc: Rpc): Promise<P.GlobalState> {
  const acc = await getAccount(rpc, P.GLOBAL);
  const d = acc && acc.owner === P.PUMP ? decodeAccount(acc.data) : null;
  if (!d || d.name !== "Global") throw new Error("The pump Global account was not found on this RPC endpoint.");
  return d.value as P.GlobalState;
}

/** A positive whole number, as the chain's slots and block heights are. Anything else is not one. */
export const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** How long a blockhash lives, as far as this page was told:
 *   lastValidBlockHeight  the last block height at which a transaction carrying it can land
 *   minSlot               a confirmed slot at or after the one the blockhash comes from. A node whose
 *                         confirmed slot is lower may not know the blockhash yet, and its
 *                         "not valid" means nothing.
 * null = not known. A send whose expiry is not known can never be declared expired. */
export interface BlockhashLife {
  lastValidBlockHeight: number | null;
  minSlot: number | null;
}

// Every blockhash this page fetched, with what the endpoint said about its life. The send flow looks
// up the blockhash that is really in the signed bytes, so the height can never be the height of
// another blockhash, whichever page, quote or refresh the transaction was built from.
const lives = new Map<string, BlockhashLife>();
const MAX_LIVES = 64;

export function blockhashLife(blockhash: string): BlockhashLife {
  return lives.get(blockhash) ?? { lastValidBlockHeight: null, minSlot: null };
}

export async function latestBlockhash(rpc: Rpc): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const r = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const v = r.value;
  if (typeof v?.blockhash === "string") {
    const was = lives.get(v.blockhash);
    const height = isCount(v.lastValidBlockHeight) ? v.lastValidBlockHeight : null;
    const slot = isCount(r.context?.slot) ? r.context.slot : null;
    // Two answers for one blockhash: keep the later of each, which can only delay "expired".
    const later = (a: number | null, b: number | null) => (a === null || b === null ? null : Math.max(a, b));
    lives.delete(v.blockhash);
    lives.set(v.blockhash, was ? { lastValidBlockHeight: later(was.lastValidBlockHeight, height), minSlot: later(was.minSlot, slot) } : { lastValidBlockHeight: height, minSlot: slot });
    if (lives.size > MAX_LIVES) lives.delete(lives.keys().next().value as string);
  }
  return v;
}

export async function getBalance(rpc: Rpc, address: string): Promise<bigint> {
  return BigInt((await rpc("getBalance", [address, { commitment: "confirmed" }])).value);
}

/** A funded public account used ONLY as the simulated fee payer when there is no wallet (or the
 * wallet is empty). Simulation checks no signatures and sends nothing, and nobody here holds this
 * account's key, so a stand-in simulation can never be sent. The first
 * of pump's own authority accounts that is a plain system account with enough SOL. */
export async function standInPayer(rpc: Rpc, g: P.GlobalState, needLamports: bigint): Promise<string> {
  const cands = ["withdraw_authority", "holder_reward_claim_authority", "admin_set_creator_authority", "authority"]
    .map((k) => g[k] as string | undefined)
    .filter((x): x is string => !!x && x !== P.SYSTEM);
  const accs = await getAccounts(rpc, cands);
  for (let i = 0; i < cands.length; i++) {
    const a = accs[i];
    if (a && a.owner === P.SYSTEM && a.data.length === 0 && a.lamports >= needLamports + 10_000_000n) return cands[i]!;
  }
  throw new Error("No funded stand-in payer was found for the simulation.");
}

export interface SimEvent {
  event: string;
  value: Decoded;
}

export interface SimResult {
  ok: boolean;
  err: unknown;
  errText: string | null;
  logs: string[];
  units: number | null;
  /** Lamports after the transaction for each watched address (null if the account does not exist). */
  post: (bigint | null)[];
  postAccounts: (Account | null)[];
  events: SimEvent[];
  /** The slot of the bank the node simulated against, when it said. */
  slot?: number | null;
}

const ERRORS = idl.errors as Record<string, string[]>;

/** Turn a simulation / transaction error into one plain sentence. */
export function explainErr(err: unknown, logs: string[] = []): string {
  if (err == null) return "";
  if (err === "NoResult") return "The endpoint's answer does not say whether the transaction works.";
  if (err === "BlockhashNotFound") return "The blockhash expired before the transaction was processed.";
  if (err === "AccountNotFound") return "The paying account does not exist on chain (it has never held SOL).";
  if (typeof err === "object" && err && "InsufficientFundsForRent" in err) return "Not enough SOL to keep an account rent-exempt.";
  if (err === "InsufficientFundsForFee") return "Not enough SOL to pay the network fee.";
  const ie = (err as any)?.InstructionError;
  if (Array.isArray(ie)) {
    const index = Number.isSafeInteger(ie[0]) ? (ie[0] as number) : 0;
    const detail = ie[1];
    const custom = detail?.Custom;
    if (typeof custom === "number") {
      if (custom === 1) return `Instruction ${index + 1} failed: not enough SOL (or tokens) in the paying account.`;
      const known = ERRORS[String(custom)];
      if (known) return `Instruction ${index + 1} failed: ${known[0]}. ${known[1]}`.trim();
      // The error's name only: the message next to it is free text from the endpoint.
      const anchor = logs.map((l) => /Error Code: ([A-Za-z0-9]{1,60})[.]/.exec(l)).find(Boolean);
      if (anchor) return `Instruction ${index + 1} failed: ${anchor[1]}.`;
      return `Instruction ${index + 1} failed with program error ${custom}.`;
    }
    return `Instruction ${index + 1} failed: ${errorWord(detail)}.`;
  }
  return errorWord(err);
}

/** An error's name from an endpoint (a runtime error is one word). Anything else is not repeated. */
function errorWord(v: unknown): string {
  const name = typeof v === "string" ? v : v && typeof v === "object" ? (Object.keys(v)[0] ?? "") : "";
  return /^[A-Za-z][A-Za-z0-9]{0,49}$/.test(name) ? name : "an error the endpoint did not name";
}

/** simulateTransaction only: read-only, nothing is broadcast.
 * sigVerify false + replaceRecentBlockhash: a dry run of unsigned bytes.
 * exact: the message with its own blockhash (the last check before a send, made with the
 * signatures zeroed: a node is never handed bytes it could broadcast). */
export async function simulate(rpc: Rpc, wireBytes: Uint8Array, watch: string[], opts: { sigVerify?: boolean; exact?: boolean } = {}): Promise<SimResult> {
  const sigVerify = !!opts.sigVerify;
  const r = await rpc("simulateTransaction", [
    b64encode(wireBytes),
    {
      encoding: "base64",
      sigVerify,
      replaceRecentBlockhash: !sigVerify && !opts.exact,
      commitment: "confirmed",
      innerInstructions: true,
      accounts: { encoding: "base64", addresses: watch },
    },
  ]);
  const v = r?.value;
  if (!v || typeof v !== "object") throw new Error("The endpoint did not answer the simulation.");
  // "No error" must be said, not left out: an answer without `err` is not a clean simulation.
  const err: unknown = v.err === undefined ? "NoResult" : v.err;
  const keys = parseTx(wireBytes).keys;
  const events: SimEvent[] = [];
  for (const grp of v.innerInstructions ?? []) {
    for (const ix of grp.instructions ?? []) {
      const prog = ix.programId ?? keys[ix.programIdIndex];
      if (prog !== P.PUMP || !ix.data) continue;
      try {
        const e = decodeEventIx(ix.data);
        if (e) events.push(e);
      } catch {
        // events are a convenience; never fail a simulation over them
      }
    }
  }
  const postAccounts: (Account | null)[] = (v.accounts ?? []).map(toAccount);
  const logs: string[] = Array.isArray(v.logs) ? v.logs.filter((l: unknown) => typeof l === "string").slice(0, 400) : [];
  return {
    ok: err === null,
    err,
    errText: err === null ? null : explainErr(err, logs),
    logs,
    units: v.unitsConsumed ?? null,
    post: postAccounts.map((a) => (a ? a.lamports : null)),
    postAccounts,
    events,
    slot: isCount(r.context?.slot) ? r.context.slot : null,
  };
}

export const findEvent = (r: SimResult, name: string): Decoded | null => r.events.find((e) => e.event === name)?.value ?? null;

// ---- coins ---------------------------------------------------------------------------------------
export interface Coin {
  mint: string;
  curve: string;
  baseProgram: string;
  decimals: number;
  supply: bigint;
  name: string | null;
  symbol: string | null;
  uri: string | null;
  creator: string;
  complete: boolean;
  solPair: boolean;
  mayhem: boolean;
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  realToken: bigint;
  unsweptCreatorFee: bigint;
  /** creator is a fee-sharing config (split between shareholders), not a wallet. */
  sharing: boolean;
}

/** name / symbol / uri from a Token-2022 mint's TokenMetadata extension (type 19). */
function token2022Metadata(data: Uint8Array): { name: string; symbol: string; uri: string } | null {
  if (data.length <= 166 || data[165] !== 1) return null;
  let o = 166;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  while (o + 4 <= data.length) {
    const type = dv.getUint16(o, true);
    const len = dv.getUint16(o + 2, true);
    o += 4;
    if (type === 0 || o + len > data.length) break;
    if (type === 19) {
      let p = o + 64; // update authority + mint
      const str = () => {
        const n = dv.getUint32(p, true);
        const s = new TextDecoder().decode(data.subarray(p + 4, p + 4 + n));
        p += 4 + n;
        return s;
      };
      try {
        return { name: str(), symbol: str(), uri: str() };
      } catch {
        return null;
      }
    }
    o += len;
  }
  return null;
}

/** Decode a coin from its mint account and its bonding-curve account. Throws if it is not a pump coin. */
export function coinFrom(mint: string, m: Account | null, c: Account | null): Coin {
  const curve = P.bondingCurve(mint);
  if (!m || (m.owner !== P.TOKEN && m.owner !== P.TOKEN22) || m.data.length < 82) throw new Error("That address is not a token mint.");
  const d = c && c.owner === P.PUMP ? decodeAccount(c.data) : null;
  if (!d || d.name !== "BondingCurve") throw new Error("That mint is not a pump.fun coin (no bonding curve).");
  const v = d.value;
  const meta = m.owner === P.TOKEN22 ? token2022Metadata(m.data) : null;
  const quote = (v.quote_mint as string | undefined) ?? P.SYSTEM;
  const creator = v.creator as string;
  return {
    mint,
    curve,
    baseProgram: m.owner,
    decimals: m.data[44]!,
    supply: readU64(m.data, 36),
    name: meta?.name ?? null,
    symbol: meta?.symbol ?? null,
    uri: meta?.uri ?? null,
    creator,
    complete: !!v.complete,
    solPair: quote === P.SYSTEM || quote === P.WSOL,
    mayhem: !!v.is_mayhem_mode,
    virtualQuote: BigInt(v.virtual_quote_reserves ?? 0),
    virtualToken: BigInt(v.virtual_token_reserves ?? 0),
    realQuote: BigInt(v.real_quote_reserves ?? 0),
    realToken: BigInt(v.real_token_reserves ?? 0),
    unsweptCreatorFee: BigInt(v.creator_fee ?? 0),
    sharing: creator === P.sharingConfig(mint),
  };
}

/** Everything the coin page needs, in one getMultipleAccounts. Throws if it is not a pump coin. */
export async function getCoin(rpc: Rpc, mint: string): Promise<Coin> {
  const [m, c] = await getAccounts(rpc, [mint, P.bondingCurve(mint)]);
  return coinFrom(mint, m ?? null, c ?? null);
}

// ---- SOL/USD, from chain -------------------------------------------------------------------------
/** Pyth's SOL/USD price feed account on Solana mainnet (push oracle, shard 0), owned by the Pyth
 * receiver program. Read like any other account; no price API is called. */
export const PYTH_SOL_USD = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
export const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_SOL_FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const USD_MAX_AGE_S = 120;

export interface UsdPrice {
  /** US dollars per SOL. */
  usd: number;
  /** Unix seconds the oracle published this price. */
  publishTime: number;
}

/** Decode the Pyth PriceUpdateV2 account. null unless it is the fully verified SOL/USD feed with a sane price. */
export function decodeSolUsd(acc: Account | null): UsdPrice | null {
  if (!acc || acc.owner !== PYTH_RECEIVER || acc.data.length < 134) return null;
  const d = acc.data;
  if (d[40] !== 1) return null; // verification level must be Full
  let feed = "";
  for (let i = 41; i < 73; i++) feed += d[i]!.toString(16).padStart(2, "0");
  if (feed !== PYTH_SOL_FEED) return null;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const price = dv.getBigInt64(73, true);
  const conf = dv.getBigUint64(81, true);
  const expo = dv.getInt32(89, true);
  const publishTime = Number(dv.getBigInt64(93, true));
  if (price <= 0n || expo > 0 || expo < -12 || conf * 50n > price) return null; // a wide confidence band is not a price
  const usd = Number(price) * 10 ** expo;
  return usd > 0.01 && usd < 1e6 ? { usd, publishTime } : null;
}

/** The price only if it is fresh enough to show next to a live market cap. */
export function freshUsd(p: UsdPrice | null, nowMs: number): number | null {
  return p && Math.abs(nowMs / 1000 - p.publishTime) <= USD_MAX_AGE_S ? p.usd : null;
}

export interface Snapshot {
  coin: Coin;
  /** Wallet lamports and raw token balance; null without a wallet. */
  sol: bigint | null;
  held: bigint | null;
  usd: UsdPrice | null;
}

/** The coin, the wallet's position and SOL/USD in ONE getMultipleAccounts. */
export async function readSnapshot(rpc: Rpc, mint: string, wallet: string | null, baseProgram: string | null = null): Promise<Snapshot> {
  const addrs = [mint, P.bondingCurve(mint), PYTH_SOL_USD];
  if (wallet) {
    addrs.push(wallet);
    // The token account's address depends on the mint's token program; before the first read both are asked for.
    for (const prog of baseProgram ? [baseProgram] : [P.TOKEN22, P.TOKEN]) addrs.push(P.ata(wallet, mint, prog));
  }
  const accs = await getAccounts(rpc, addrs);
  const coin = coinFrom(mint, accs[0] ?? null, accs[1] ?? null);
  let sol: bigint | null = null;
  let held: bigint | null = null;
  if (wallet) {
    sol = accs[3]?.lamports ?? 0n;
    const progs = baseProgram ? [baseProgram] : [P.TOKEN22, P.TOKEN];
    const a = accs[4 + progs.indexOf(coin.baseProgram)];
    held = a && a.owner === coin.baseProgram && a.data.length >= 72 ? readU64(a.data, 64) : 0n;
  }
  return { coin, sol, held, usd: decodeSolUsd(accs[2] ?? null) };
}

/** Raw token balance of owner's associated account for a mint (0 if it does not exist). */
export async function tokenBalance(rpc: Rpc, owner: string, mint: string, program: string): Promise<bigint> {
  const a = await getAccount(rpc, P.ata(owner, mint, program));
  return a && a.data.length >= 72 ? readU64(a.data, 64) : 0n;
}

// ---- creator fees (SOL) --------------------------------------------------------------------------
export interface FeeStatus {
  creator: string;
  /** Lamports claimable from the pump creator vault (above rent). */
  vault: bigint;
  /** Wrapped SOL in the PumpSwap creator vault (migrated coins). */
  ammVault: bigint;
  /** Fees still sitting on the curves of the coins passed in. */
  unswept: { mint: string; lamports: bigint }[];
  total: bigint;
  /** What a claim must leave behind to open the pump creator vault (0 when it already exists). Paid once. */
  deposit: bigint;
}

export async function feeStatus(rpc: Rpc, creator: string, mints: string[] = []): Promise<FeeStatus> {
  const vault = P.creatorVault(creator);
  const ammAta = P.ata(P.ammVaultAuthority(creator), P.WSOL, P.TOKEN);
  const curves = mints.map(P.bondingCurve);
  const accs = await getAccounts(rpc, [vault, ammAta, P.RENT_SYSVAR, ...curves]);
  const rent = P.rentExemptEmpty(accs[2]?.data ?? new Uint8Array(0));
  const v = accs[0];
  const a = accs[1];
  const vaultLamports = v && v.lamports > rent ? v.lamports - rent : 0n;
  const amm = a && a.data.length >= 72 ? readU64(a.data, 64) : 0n;
  const unswept: FeeStatus["unswept"] = [];
  mints.forEach((mint, i) => {
    const c = accs[3 + i];
    const d = c && c.owner === P.PUMP ? decodeAccount(c.data) : null;
    if (!d || d.name !== "BondingCurve" || d.value.creator !== creator) return;
    const quote = (d.value.quote_mint as string | undefined) ?? P.SYSTEM;
    const fee = BigInt(d.value.creator_fee ?? 0);
    if (fee > 0n && (quote === P.SYSTEM || quote === P.WSOL)) unswept.push({ mint, lamports: fee });
  });
  const deposit = unswept.length && (v?.lamports ?? 0n) < rent ? rent - (v?.lamports ?? 0n) : 0n;
  return { creator, deposit, vault: vaultLamports, ammVault: amm, unswept, total: vaultLamports + amm + unswept.reduce((n, u) => n + u.lamports, 0n) };
}

/** Instructions that move everything in `st` to the creator. */
/** Does this claim close the payer's wrapped SOL account? (PumpSwap fees arrive as wrapped SOL, and
 * closing the account is what turns them into SOL. Only the account's owner can close it.) */
const claimClosesWrappedSol = (st: FeeStatus, payer: string): boolean => st.ammVault > 0n && payer === st.creator;

/** What the user must be told in plain words before signing this claim. Empty when there is nothing. */
export function claimNotices(st: FeeStatus, payer: string): string[] {
  if (!claimClosesWrappedSol(st, payer)) return [];
  return ["This claim closes your wrapped SOL account. Everything in that account comes back to your wallet as plain SOL: these fees, and any wrapped SOL you already had there. Nothing is lost, but if you keep wrapped SOL on purpose you will have to wrap it again."];
}

export function claimPlan(st: FeeStatus, payer: string): { ixs: import("./tx.js").Ix[]; labels: string[] } {
  const ixs: import("./tx.js").Ix[] = [];
  const labels: string[] = [];
  for (const u of st.unswept) {
    ixs.push(P.sweepCreatorFeeIx(payer, u.mint, st.creator));
    labels.push(`pump.sweep_creator_fee (${u.mint.slice(0, 6)}…, from the curve to your vault)`);
  }
  if (st.ammVault > 0n) {
    ixs.push(P.ataIdempotentIx(payer, st.creator, P.WSOL, P.TOKEN));
    labels.push("AssociatedToken.CreateIdempotent (your wrapped SOL account)");
    ixs.push(P.collectCoinCreatorFeeIx(st.creator));
    labels.push("pump_amm.collect_coin_creator_fee (PumpSwap vault to you, as wrapped SOL)");
    if (claimClosesWrappedSol(st, payer)) {
      ixs.push(P.closeTokenAccountIx(P.ata(st.creator, P.WSOL, P.TOKEN), st.creator, st.creator));
      labels.push("Token.CloseAccount (closes your whole wrapped SOL account: these fees and any wrapped SOL already in it come back to you as SOL)");
    }
  }
  if (st.vault > 0n || st.unswept.length) {
    ixs.push(P.collectCreatorFeeV2Ix(st.creator));
    labels.push("pump.collect_creator_fee_v2 (your vault to you)");
  }
  return { ixs, labels };
}
