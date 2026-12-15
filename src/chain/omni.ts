// OMNI: a coin's creator fees, split on chain between up to 8 chains, locked at launch.
//
// Ported from products/feeworks/fw.py + products/omni/omni.py, where every instruction below was
// simulated on mainnet (2026-12-14):
//   - create_fee_sharing_config: the coin's creator pays; the config becomes bonding_curve.creator.
//   - update_fee_shares_v2: ONE time per coin (6024 after that), shares in bps totalling 10,000,
//     at most 10 shareholders (12 -> 6011). Remaining accounts are the CURRENT shareholders, which
//     right after create_fee_sharing_config is the creator alone (passing the new ones gives 6020).
//   - Split right after create, BEFORE any buy: the curve has no creator_fee yet, so no sweep is needed
//     (a creator_fee on the curve blocks the split with 6095 CreatorFeesNotSwept).
//   - The dev buy after the split names the sharing config as the creator (it is the curve creator now).
import { concat, pk, u16le, u32le, utf8 } from "./bytes.js";
import { pda } from "./pda.js";
import {
  ATA_PROGRAM,
  AMM_EVT,
  EVT,
  GLOBAL,
  PUMP,
  PUMP_AMM,
  PUMP_FEES,
  SYSTEM,
  TOKEN,
  WSOL,
  ata,
  bondingCurve,
  creatorVault,
  sharingConfig,
  ammVaultAuthority,
} from "./pump.js";
import type { Ix, Meta } from "./tx.js";

export const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const FEES_EVT = pda(["__event_authority"], PUMP_FEES);
const DISC_CREATE_CFG = Uint8Array.from([195, 78, 86, 76, 111, 52, 251, 213]);
const DISC_UPDATE_SHARES_V2 = Uint8Array.from([111, 251, 49, 6, 78, 78, 106, 18]);
export const MAX_ROUTES = 8;

const m = (pubkey: string, signer = false, writable = false): Meta => ({ pubkey, signer, writable });

/** Chains a coin can be paid on. `bridge: "direct"` = pump pays the address itself (Solana). */
export interface ChainInfo {
  key: string;
  name: string;
  coin: string;
  tick: string;
  kind: "btc" | "evm" | "sol";
  bridge: "direct" | "near" | "relay";
  /** Measured 2026-12-14 at a 1 SOL batch. */
  feePct: number;
  batchSol: number;
  /** an Ethereum layer 2 (shown in its own group) */
  l2?: boolean;
}

export const CHAINS: ChainInfo[] = [
  { key: "btc", name: "Bitcoin", coin: "BTC", tick: "BTC", kind: "btc", bridge: "near", feePct: 1.7, batchSol: 1 },
  { key: "eth", name: "Ethereum", coin: "ETH", tick: "ETH", kind: "evm", bridge: "near", feePct: 0.28, batchSol: 0.25 },
  { key: "sol", name: "Solana", coin: "SOL", tick: "SOL", kind: "sol", bridge: "direct", feePct: 0, batchSol: 0 },
  { key: "hyperevm", name: "Hyperliquid", coin: "HYPE", tick: "HYPE", kind: "evm", bridge: "relay", feePct: 0.75, batchSol: 0.25 },
  { key: "elysium", name: "Elysium", coin: "HYPE", tick: "ELY", kind: "evm", bridge: "relay", feePct: 0.48, batchSol: 0.25 },
  { key: "bsc", name: "BNB Chain", coin: "BNB", tick: "BNB", kind: "evm", bridge: "near", feePct: 0.34, batchSol: 0.25 },
  { key: "base", name: "Base", coin: "ETH", tick: "BASE", kind: "evm", bridge: "near", feePct: 0.21, batchSol: 0.25, l2: true },
  { key: "hood", name: "Robinhood Chain", coin: "ETH", tick: "HOOD", kind: "evm", bridge: "near", feePct: 0.27, batchSol: 0.25, l2: true },
  { key: "arb", name: "Arbitrum", coin: "ETH", tick: "ARB", kind: "evm", bridge: "near", feePct: 0.36, batchSol: 0.25, l2: true },
  { key: "op", name: "Optimism", coin: "ETH", tick: "OP", kind: "evm", bridge: "near", feePct: 0.4, batchSol: 0.25, l2: true },
  { key: "pol", name: "Polygon", coin: "POL", tick: "POL", kind: "evm", bridge: "near", feePct: 0.45, batchSol: 0.25, l2: true },
  { key: "scroll", name: "Scroll", coin: "ETH", tick: "SCR", kind: "evm", bridge: "near", feePct: 0.41, batchSol: 0.25, l2: true },
];
/** Block explorers for payout addresses and destination transactions. */
export const EXPLORER: Record<string, string> = {
  btc: "https://mempool.space/", eth: "https://etherscan.io/", base: "https://basescan.org/", bsc: "https://bscscan.com/",
  hood: "https://explorer.chain.robinhood.com/", arb: "https://arbiscan.io/", op: "https://optimistic.etherscan.io/", pol: "https://polygonscan.com/", scroll: "https://scrollscan.com/", hyperevm: "https://hyperevmscan.io/", elysium: "https://explorer.elysium.xyz/", sol: "https://solscan.io/",
};
export const addrUrl = (chain: string, a: string): string => EXPLORER[chain] + (chain === "sol" ? "account/" : "address/") + a;
export const chainByKey = (k: string): ChainInfo | undefined => CHAINS.find((c) => c.key === k);

export interface Route {
  chain: string;
  bps: number;
  /** Where the coins land: bc1…/1…/3… for btc, 0x… for EVM chains, a Solana address for sol. */
  recipient: string;
  /** The Solana address that receives this route's share on chain (vault, or the recipient for sol). */
  vault: string;
}

const BTC_RE = /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Plain-words problem with this address for this chain, or null when it looks right. */
export function addressProblem(chain: ChainInfo, a: string): string | null {
  const s = a.trim();
  if (!s) return `Enter the ${chain.name} address that gets paid.`;
  if (chain.kind === "btc" && !BTC_RE.test(s)) return "That is not a Bitcoin address (bc1…, 1… or 3…).";
  if (chain.kind === "evm" && !EVM_RE.test(s)) return `That is not an ${chain.name} address (0x and 40 hex characters).`;
  if (chain.kind === "sol") {
    if (!SOL_RE.test(s)) return "That is not a Solana address.";
    try {
      if (pk(s).length !== 32) return "That is not a Solana address.";
    } catch {
      return "That is not a Solana address.";
    }
  }
  return null;
}

/** Even split in bps that always totals 10,000 (the remainder goes to the first routes). */
export function evenBps(n: number): number[] {
  const base = Math.floor(10_000 / n);
  return Array.from({ length: n }, (_, i) => base + (i < 10_000 - base * n ? 1 : 0));
}

/** Plain-words problem with the whole split, or null. */
export function splitProblem(routes: { chain: string; bps: number }[]): string | null {
  if (!routes.length) return "Pick at least one chain.";
  if (routes.length > MAX_ROUTES) return `Pick at most ${MAX_ROUTES} chains.`;
  if (routes.some((r) => !Number.isInteger(r.bps) || r.bps <= 0)) return "Every chain needs a share above 0%.";
  const total = routes.reduce((n, r) => n + r.bps, 0);
  if (total !== 10_000) return `The shares add up to ${(total / 100).toFixed(2)}%. They must add up to 100%.`;
  if (new Set(routes.map((r) => r.chain)).size !== routes.length) return "Each chain can only be picked once.";
  return null;
}

// ---------------------------------------------------------------- instructions

/** pump_fees.create_fee_sharing_config. Account order copied from a real mainnet tx (fw.py). Pool: none before graduation. */
export function createSharingConfigIx(mint: string, creator: string): Ix {
  return {
    program: PUMP_FEES,
    data: DISC_CREATE_CFG,
    accounts: [
      m(FEES_EVT), m(PUMP_FEES), m(creator, true, true), m(GLOBAL), m(mint), m(sharingConfig(mint), false, true), m(SYSTEM),
      m(bondingCurve(mint), false, true), m(PUMP), m(EVT), m(PUMP_FEES), m(PUMP_AMM), m(AMM_EVT),
    ],
  };
}

/** pump_fees.update_fee_shares_v2: the one-time, final split. `current` = shareholders before (the creator). */
export function updateSharesIx(mint: string, authority: string, shares: [string, number][], current: string[] = [authority]): Ix {
  const cfg = sharingConfig(mint);
  const pcv = creatorVault(cfg);
  const ccva = ammVaultAuthority(cfg);
  const data = concat(DISC_UPDATE_SHARES_V2, u32le(shares.length), ...shares.map(([a, bps]) => concat(pk(a), u16le(bps))));
  return {
    program: PUMP_FEES,
    data,
    accounts: [
      m(FEES_EVT), m(PUMP_FEES), m(authority, true, true), m(GLOBAL), m(mint), m(cfg, false, true), m(bondingCurve(mint)),
      m(pcv, false, true), m(ata(pcv, WSOL, TOKEN), false, true), m(SYSTEM), m(PUMP), m(EVT), m(PUMP_AMM), m(AMM_EVT),
      m(WSOL), m(TOKEN), m(ATA_PROGRAM), m(ccva, false, true), m(ata(ccva, WSOL, TOKEN), false, true),
      ...current.map((a) => m(a, false, true)),
    ],
  };
}

/** The on-chain record the keeper reads: which chain each vault pays and where. Signed by the creator. */
export function registryMemo(routes: Route[]): string {
  return "OMNI1 " + routes.map((r) => `${r.chain}:${r.bps}:${r.vault}:${r.recipient.trim()}`).join(" ");
}

export function memoIx(text: string, signer: string): Ix {
  return { program: MEMO, data: utf8(text), accounts: [m(signer, true, false)] };
}

/** A 0-lamport transfer that tags the launch with the OMNI registry address, so the keeper finds every
 *  OMNI coin with one getSignaturesForAddress call. Moves nothing. */
export function registryTagIx(from: string, registry: string): Ix {
  const data = concat(u32le(2), new Uint8Array(8)); // System transfer, 0 lamports
  return { program: SYSTEM, data, accounts: [m(from, true, true), m(registry, false, true)] };
}

export interface SplitPlan {
  ixs: Ix[];
  labels: string[];
  /** The curve's creator after the split: pass it as `creator` to the dev buy. */
  feeCreator: string;
}

/** Everything that goes right after create_v2 to lock the split. */
export function splitIxs(mint: string, creator: string, routes: Route[], registry?: string): SplitPlan {
  const p = splitProblem(routes);
  if (p) throw new Error(p);
  const shares: [string, number][] = routes.map((r) => [r.vault, r.bps]);
  if (new Set(shares.map(([a]) => a)).size !== shares.length) throw new Error("Two chains share the same vault address.");
  return {
    ixs: [createSharingConfigIx(mint, creator), updateSharesIx(mint, creator, shares), memoIx(registryMemo(routes), creator), ...(registry ? [registryTagIx(creator, registry)] : [])],
    labels: [
      "pump_fees.create_fee_sharing_config",
      `pump_fees.update_fee_shares_v2 (${routes.length} chain${routes.length > 1 ? "s" : ""}, locked forever)`,
      "Memo (OMNI record: chain, share, vault, payout address)",
      ...(registry ? ["System.transfer 0 SOL (tags the OMNI registry)"] : []),
    ],
    feeCreator: sharingConfig(mint),
  };
}
