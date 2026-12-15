// Turns "what the user asked for" into unsigned transactions. Pure.
//
// Two layouts for a launch:
//   "v1"     one v1 transaction: create_v2 [+ ATA + buy_v2].
//            Needs a wallet that signs v1 (about 1.5 KB with a dev buy; v0 stops at 1232 bytes).
//   "split"  v0 transactions any wallet signs: create_v2 alone, then (with a dev buy) ATA + buy_v2
//            as a second transaction. The dev buy is then NOT in the create: others can buy first.
import { utf8 } from "./bytes.js";
import { splitIxs as omniSplitIxs, type Route } from "./omni.js";
import {
  ataIdempotentIx,
  buyV2Ix,
  createV2Ix,
  firstBuyQuote,
  bondingCurve,
  TOKEN22,
  type GlobalState,
} from "./pump.js";
import {
  compile,
  cuLimitIx,
  cuPriceIx,
  emptySigs,
  LEGACY_MAX_BYTES,
  LOADED_DATA_LIMIT,
  messageV0,
  messageV1,
  microPrice,
  V1_MAX_BYTES,
  wire,
  type Ix,
  type TxVersion,
} from "./tx.js";

export const DEFAULT_PRIORITY_LAMPORTS = 100_000n; // 0.0001 SOL default
export const CU_CREATE = 300_000; // create + dev buy uses about 215k
export const CU_TRADE = 150_000;
export const CU_OMNI = 1_000_000; // create + 8-way split + dev buy: about 610k measured on mainnet sim (2026-12-14)
export const BASE_FEE_PER_SIG = 5_000n;
export const MAX_DEV_BUY_LAMPORTS = 2_000_000_000n; // 2 SOL cap
export const PLACEHOLDER_URI = "https://ipfs.io/ipfs/bafkreiplaceholderplaceholderplaceholderplaceholder00";

export type LaunchFormat = "v1" | "split";

export interface BuiltTx {
  /** What this transaction is, in plain words. */
  title: string;
  version: TxVersion;
  message: Uint8Array;
  /** Required signers, in signature order. signers[0] pays the fee. */
  signers: string[];
  /** The instructions as built (ComputeBudget included on v0). */
  ixs: Ix[];
  labels: string[];
  /** Unsigned wire bytes (zeroed signatures), for simulation and for the wallet. */
  unsigned: Uint8Array;
  priorityLamports: bigint;
  cuLimit: number;
  /** Network fee: base fee per signature + priority fee. */
  feeLamports: bigint;
}

export interface CoinFields {
  name: string;
  symbol: string;
  uri: string;
}

/** Normalise and check name / ticker / URI. Throws with a plain message. */
export function validateCoin(c: CoinFields): CoinFields {
  const name = c.name.trim();
  const symbol = c.symbol.trim().replace(/^\$+/, "");
  const uri = c.uri.trim();
  if (!name) throw new Error("Enter a name.");
  if (!symbol) throw new Error("Enter a ticker.");
  if (utf8(name).length > 32) throw new Error("Name is over 32 bytes.");
  if (utf8(symbol).length > 13) throw new Error("Ticker is over 13 bytes.");
  if (!/^https:\/\/\S+$/.test(uri) && !/^ipfs:\/\/\S+$/.test(uri)) throw new Error("Metadata URI must start with https:// or ipfs://");
  if (utf8(uri).length > 200) throw new Error("Metadata URI is over 200 bytes.");
  return { name, symbol, uri };
}

export function checkDevBuy(lamports: bigint): void {
  if (lamports < 0n) throw new Error("Dev buy cannot be negative.");
  if (lamports > MAX_DEV_BUY_LAMPORTS) throw new Error("Dev buy is capped at 2 SOL.");
}

function finish(title: string, version: TxVersion, payer: string, ixs: Ix[], labels: string[], blockhash: string, prio: bigint, cu: number): BuiltTx {
  let all = ixs;
  let message: Uint8Array;
  if (version === 1) {
    message = messageV1(compile(payer, ixs), blockhash, { priorityLamports: prio, cuLimit: cu, loadedDataLimit: LOADED_DATA_LIMIT });
  } else {
    all = [cuLimitIx(cu), cuPriceIx(microPrice(prio, cu)), ...ixs];
    labels = [`ComputeBudget.SetComputeUnitLimit (${cu.toLocaleString("en-US")})`, "ComputeBudget.SetComputeUnitPrice", ...labels];
    message = messageV0(compile(payer, all), blockhash);
  }
  const c = compile(payer, all);
  const signers = c.keys.slice(0, c.header[0]);
  const unsigned = wire(message, emptySigs(signers.length));
  const max = version === 1 ? V1_MAX_BYTES : LEGACY_MAX_BYTES;
  if (unsigned.length > max) throw new Error(`Transaction is ${unsigned.length} bytes; the limit for this format is ${max}.`);
  // On v0 the fee actually charged is ceil(cu * microPrice / 1e6) <= prio.
  return { title, version, message, signers, ixs: all, labels, unsigned, priorityLamports: prio, cuLimit: cu, feeLamports: BASE_FEE_PER_SIG * BigInt(signers.length) + prio };
}

export interface LaunchInput extends CoinFields {
  user: string;
  mint: string;
  devBuyLamports: bigint;
  priorityLamports: bigint;
  cuLimit?: number;
  blockhash: string;
  format: LaunchFormat;
  /** Needed only with a dev buy. */
  global?: GlobalState;
  feeRecipient?: string;
  buyback?: string;
  /** OMNI: the locked fee split, placed right after create_v2 and before any buy (src/chain/omni.ts). */
  omni?: { routes: Route[]; registry?: string };
}

export interface LaunchPlan {
  format: LaunchFormat;
  mint: string;
  curve: string;
  txs: BuiltTx[];
  devBuy: { tokens: bigint; maxSolCost: bigint; pctSupply: number; inCreate: boolean } | null;
  /** Upper bound on what leaves the wallet apart from rent: dev buy cap + network fees. */
  feeLamports: bigint;
}

export function buildLaunch(i: LaunchInput): LaunchPlan {
  const coin = validateCoin(i);
  checkDevBuy(i.devBuyLamports);
  const cu = i.cuLimit ?? CU_CREATE;
  const create = createV2Ix({ user: i.user, mint: i.mint, ...coin });
  const createLabel = "pump.create_v2 (Token-2022 mint, SOL pair)";
  // With an OMNI split the curve's creator is the sharing config by the time the dev buy runs, and
  // the split must land before any buy puts a creator fee on the curve: so it all goes in ONE v1 tx.
  if (i.omni && i.format !== "v1") throw new Error("An OMNI launch locks its split in the same transaction as the create, which needs a wallet that signs v1 transactions (Phantom, Solflare and Backpack do).");
  const split = i.omni ? omniSplitIxs(i.mint, i.user, i.omni.routes, i.omni.registry) : null;
  const splitIxs = split?.ixs ?? [];
  const splitLabels = split?.labels ?? [];
  const buyCreator = split?.feeCreator ?? i.user;
  let buyIxs: Ix[] = [];
  let buyLabels: string[] = [];
  let devBuy: LaunchPlan["devBuy"] = null;
  if (i.devBuyLamports > 0n) {
    if (!i.global || !i.feeRecipient || !i.buyback) throw new Error("A dev buy needs the pump Global state.");
    // pump's Global is read from an endpoint. Its starting reserves are pinned: different numbers mean
    // pump changed its launch curve, or the endpoint is lying, and either way no dev buy is built.
    if (i.global.initial_virtual_sol_reserves !== 30_000_000_000n || i.global.initial_virtual_token_reserves !== 1_073_000_000_000_000n || i.global.initial_real_token_reserves !== 793_100_000_000_000n || i.global.token_total_supply !== 1_000_000_000_000_000n)
      throw new Error("pump's starting reserves are not the known ones (pump changed them, or the endpoint is wrong). A launch without a dev buy still works.");
    const q = firstBuyQuote(i.global, i.devBuyLamports);
    buyIxs = [
      ataIdempotentIx(i.user, i.user, i.mint, TOKEN22),
      buyV2Ix({ user: i.user, mint: i.mint, creator: buyCreator, feeRecipient: i.feeRecipient, buyback: i.buyback }, q.tokens, i.devBuyLamports),
    ];
    buyLabels = ["AssociatedToken.CreateIdempotent (your Token-2022 account)", "pump.buy_v2 (dev buy, SOL)"];
    devBuy = { tokens: q.tokens, maxSolCost: i.devBuyLamports, pctSupply: q.pctSupply, inCreate: i.format === "v1" };
  }
  const txs: BuiltTx[] = [];
  if (i.format === "v1") {
    txs.push(finish(devBuy ? "Create the coin and dev buy" : "Create the coin", 1, i.user, [create, ...splitIxs, ...buyIxs], [createLabel, ...splitLabels, ...buyLabels], i.blockhash, i.priorityLamports, i.omni ? Math.max(cu, CU_OMNI) : cu));
  } else {
    txs.push(finish("Create the coin", 0, i.user, [create], [createLabel], i.blockhash, i.priorityLamports, cu));
    if (devBuy) txs.push(finish("Dev buy", 0, i.user, buyIxs, buyLabels, i.blockhash, i.priorityLamports, CU_TRADE));
  }
  return { format: i.format, mint: i.mint, curve: bondingCurve(i.mint), txs, devBuy, feeLamports: txs.reduce((n, t) => n + t.feeLamports, 0n) };
}

/** A single-signer v0 transaction (buy, sell, claim). Every current wallet signs v0. */
export function buildSimple(title: string, payer: string, ixs: Ix[], labels: string[], blockhash: string, priorityLamports: bigint, cuLimit = CU_TRADE): BuiltTx {
  return finish(title, 0, payer, ixs, labels, blockhash, priorityLamports, cuLimit);
}
