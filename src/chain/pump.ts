// pump.fun instructions, built byte for byte from the program IDL and real mainnet transactions
// as the program expects them. Pure: every input is passed in, nothing is fetched, nothing is signed.
import { concat, pk, u32le, u64le, unhex, utf8 } from "./bytes.js";
import { pda } from "./pda.js";
import type { Ix, Meta } from "./tx.js";

export const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_FEES = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
export const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const MAYHEM = "MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const SYSTEM = "11111111111111111111111111111111";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const WSOL = "So11111111111111111111111111111111111111112";
export const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
export const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111";
/** Minimum balance of a 0-byte account, from the rent sysvar. It changes on mainnet, so it is read, never assumed. */
export function rentExemptEmpty(d: Uint8Array): bigint {
  if (d.length < 17) throw new Error("The rent rate could not be read from chain.");
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const rent = Number(v.getBigUint64(0, true)) * 128 * v.getFloat64(8, true);
  if (!Number.isSafeInteger(Math.ceil(rent)) || rent <= 0) throw new Error("The rent rate could not be read from chain.");
  return BigInt(Math.ceil(rent));
}

export const DISC = {
  create_v2: Uint8Array.from([214, 144, 76, 236, 95, 139, 49, 180]),
  buy_v2: Uint8Array.from([184, 23, 238, 97, 103, 197, 211, 61]),
  sell_v3: Uint8Array.from([28, 146, 222, 119, 38, 196, 105, 213]),
  collect_creator_fee_v2: unhex("cf118af204221338"),
  sweep_creator_fee: unhex("20f6bf3408c949ba"),
  collect_coin_creator_fee: unhex("a039592ab58b2b42"),
};

export const GLOBAL = pda(["global"], PUMP);
export const MINT_AUTH = pda(["mint-authority"], PUMP);
export const EVT = pda(["__event_authority"], PUMP);
export const AMM_EVT = pda(["__event_authority"], PUMP_AMM);
export const FEE_CONFIG = pda(["fee_config", pk(PUMP)], PUMP_FEES);
export const GLOBAL_VOL = pda(["global_volume_accumulator"], PUMP);
export const MAYHEM_GLOBAL_PARAMS = pda(["global-params"], MAYHEM);
export const MAYHEM_SOL_VAULT = pda(["sol-vault"], MAYHEM);
export const AMM_GLOBAL_CONFIG = pda(["global_config"], PUMP_AMM);

export const ata = (owner: string, mint: string, prog: string): string => pda([pk(owner), pk(prog), pk(mint)], ATA_PROGRAM);
export const bondingCurve = (mint: string): string => pda(["bonding-curve", pk(mint)], PUMP);
export const creatorVault = (creator: string): string => pda(["creator-vault", pk(creator)], PUMP);
export const sharingConfig = (mint: string): string => pda(["sharing-config", pk(mint)], PUMP_FEES);
export const userVolume = (user: string): string => pda(["user_volume_accumulator", pk(user)], PUMP);
export const ammVaultAuthority = (creator: string): string => pda(["creator_vault", pk(creator)], PUMP_AMM);
export const mayhemState = (mint: string): string => pda(["mayhem-state", pk(mint)], MAYHEM);

type A = [string, boolean, boolean]; // address, signer, writable
const metas = (a: A[]): Meta[] => a.map(([pubkey, signer, writable]) => ({ pubkey, signer, writable }));
const str = (v: string): Uint8Array => {
  const b = utf8(v);
  return concat(u32le(b.length), b);
};

export interface CreateArgs {
  user: string;
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  /** Address recorded on the curve as the creator-fee recipient. Default: the user. */
  creator?: string;
}

/** pump.create_v2: Token-2022 mint, SOL pair, mayhem / cashback / holder rewards off, standard fee. */
export function createV2Ix(a: CreateArgs): Ix {
  const curve = bondingCurve(a.mint);
  const accts: A[] = [
    [a.mint, true, true],
    [MINT_AUTH, false, false],
    [curve, false, true],
    [ata(curve, a.mint, TOKEN22), false, true],
    [GLOBAL, false, false],
    [a.user, true, true],
    [SYSTEM, false, false],
    [TOKEN22, false, false],
    [ATA_PROGRAM, false, false],
    [MAYHEM, false, true],
    [MAYHEM_GLOBAL_PARAMS, false, false],
    [MAYHEM_SOL_VAULT, false, true],
    [mayhemState(a.mint), false, true],
    [ata(MAYHEM_SOL_VAULT, a.mint, TOKEN22), false, true],
    [EVT, false, false],
    [PUMP, false, false],
  ];
  // name, symbol, uri, creator, is_mayhem_mode, is_cashback_enabled, creator_fee_bps u64, is_holder_reward
  const data = concat(DISC.create_v2, str(a.name), str(a.symbol), str(a.uri), pk(a.creator ?? a.user), [0], [0], u64le(0n), [0]);
  return { program: PUMP, accounts: metas(accts), data };
}

export function ataIdempotentIx(payer: string, owner: string, mint: string, prog: string): Ix {
  return {
    program: ATA_PROGRAM,
    data: Uint8Array.from([1]),
    accounts: metas([
      [payer, true, true],
      [ata(owner, mint, prog), false, true],
      [owner, false, false],
      [mint, false, false],
      [SYSTEM, false, false],
      [prog, false, false],
    ]),
  };
}

export interface TradeArgs {
  user: string;
  mint: string;
  /** BondingCurve.creator (the dev wallet on a fresh create unless a separate creator was set). */
  creator: string;
  /** One of Global.fee_recipients, and one of Global.buyback_fee_recipients. */
  feeRecipient: string;
  buyback: string;
  /** Token program that owns the coin's mint. Coins from create_v2 are Token-2022. */
  baseProgram?: string;
}

/** pump.buy_v2: buy exactly `amount` base units, paying at most `maxSolCost` lamports. 27 accounts. */
export function buyV2Ix(t: TradeArgs, amount: bigint, maxSolCost: bigint): Ix {
  const base = t.baseProgram ?? TOKEN22;
  const curve = bondingCurve(t.mint);
  const vault = creatorVault(t.creator);
  const uva = userVolume(t.user);
  const W = WSOL;
  const QP = TOKEN;
  const accts: A[] = [
    [GLOBAL, false, false],
    [t.mint, false, false],
    [W, false, false],
    [base, false, false],
    [QP, false, false],
    [ATA_PROGRAM, false, false],
    [t.feeRecipient, false, true],
    [ata(t.feeRecipient, W, QP), false, true],
    [t.buyback, false, true],
    [ata(t.buyback, W, QP), false, true],
    [curve, false, true],
    [ata(curve, t.mint, base), false, true],
    [ata(curve, W, QP), false, true],
    [t.user, true, true],
    [ata(t.user, t.mint, base), false, true],
    [ata(t.user, W, QP), false, true],
    [vault, false, true],
    [ata(vault, W, QP), false, true],
    [sharingConfig(t.mint), false, false],
    [GLOBAL_VOL, false, false],
    [uva, false, true],
    [ata(uva, W, QP), false, true],
    [FEE_CONFIG, false, false],
    [PUMP_FEES, false, false],
    [SYSTEM, false, false],
    [EVT, false, false],
    [PUMP, false, false],
  ];
  return { program: PUMP, accounts: metas(accts), data: concat(DISC.buy_v2, u64le(amount), u64le(maxSolCost)) };
}

/** pump.sell_v3: sell `amount` base units for at least `minSolOut` lamports. 17 accounts. */
export function sellV3Ix(t: Omit<TradeArgs, "creator" | "feeRecipient">, amount: bigint, minSolOut: bigint): Ix {
  const base = t.baseProgram ?? TOKEN22;
  const curve = bondingCurve(t.mint);
  const accts: A[] = [
    [GLOBAL, false, false],
    [t.mint, false, false],
    [WSOL, false, false],
    [base, false, false],
    [TOKEN, false, false],
    [curve, false, true],
    [ata(curve, t.mint, base), false, true],
    [ata(curve, WSOL, TOKEN), false, true],
    [t.user, true, true],
    [ata(t.user, t.mint, base), false, true],
    [ata(t.user, WSOL, TOKEN), false, true],
    [userVolume(t.user), false, true],
    [FEE_CONFIG, false, false],
    [t.buyback, false, true],
    [SYSTEM, false, false],
    [EVT, false, false],
    [PUMP, false, false],
  ];
  return { program: PUMP, accounts: metas(accts), data: concat(DISC.sell_v3, u64le(amount), u64le(minSolOut)) };
}

// ---- creator fees (SOL pair) ---------------------------------------------------------------------
/** pump.sweep_creator_fee: BondingCurve.creator_fee -> the creator's vault. Anyone can run it. */
export function sweepCreatorFeeIx(payer: string, mint: string, creator: string): Ix {
  const curve = bondingCurve(mint);
  const vault = creatorVault(creator);
  return {
    program: PUMP,
    data: DISC.sweep_creator_fee,
    accounts: metas([
      [payer, true, true],
      [GLOBAL, false, false],
      [mint, false, false],
      [WSOL, false, false],
      [TOKEN, false, false],
      [ATA_PROGRAM, false, false],
      [SYSTEM, false, false],
      [curve, false, true],
      [ata(curve, WSOL, TOKEN), false, true],
      [vault, false, true],
      [ata(vault, WSOL, TOKEN), false, true],
      [EVT, false, false],
      [PUMP, false, false],
    ]),
  };
}

/** pump.collect_creator_fee_v2: creator vault -> creator, in lamports. Pays only the creator. */
export function collectCreatorFeeV2Ix(creator: string): Ix {
  const vault = creatorVault(creator);
  return {
    program: PUMP,
    data: DISC.collect_creator_fee_v2,
    accounts: metas([
      [creator, false, true],
      [ata(creator, WSOL, TOKEN), false, true],
      [vault, false, true],
      [ata(vault, WSOL, TOKEN), false, true],
      [WSOL, false, false],
      [TOKEN, false, false],
      [ATA_PROGRAM, false, false],
      [SYSTEM, false, false],
      [EVT, false, false],
      [PUMP, false, false],
    ]),
  };
}

/** pump_amm.collect_coin_creator_fee: PumpSwap creator vault -> the creator's wrapped SOL account. */
export function collectCoinCreatorFeeIx(creator: string): Ix {
  const auth = ammVaultAuthority(creator);
  return {
    program: PUMP_AMM,
    data: DISC.collect_coin_creator_fee,
    accounts: metas([
      [WSOL, false, false],
      [TOKEN, false, false],
      [creator, false, false],
      [auth, false, false],
      [ata(auth, WSOL, TOKEN), false, true],
      [ata(creator, WSOL, TOKEN), false, true],
      [AMM_EVT, false, false],
      [PUMP_AMM, false, false],
    ]),
  };
}

/** SPL Token CloseAccount: unwraps a wrapped-SOL account back to its owner. */
export function closeTokenAccountIx(account: string, dest: string, owner: string): Ix {
  return {
    program: TOKEN,
    data: Uint8Array.from([9]),
    accounts: metas([
      [account, false, true],
      [dest, false, true],
      [owner, true, false],
    ]),
  };
}

// ---- curve math ----------------------------------------------------------------------------------
export interface GlobalState {
  initial_virtual_token_reserves: bigint;
  initial_virtual_sol_reserves: bigint;
  initial_real_token_reserves: bigint;
  token_total_supply: bigint;
  fee_recipient: string;
  fee_recipients: string[];
  buyback_fee_recipients: string[];
  [k: string]: any;
}

/** First-tier fees at 0 market cap: protocol 95 bps + creator 30 bps. */
export const FIRST_BUY_FEE_BPS = 125n;

/** Tokens for a dev buy of `lamports` total spend on a brand-new SOL curve, with 0.2% headroom. */
export function firstBuyQuote(g: GlobalState, lamports: bigint): { tokens: bigint; pctSupply: number } {
  const vs = g.initial_virtual_sol_reserves;
  const vt = g.initial_virtual_token_reserves;
  const net = (lamports * 10_000n) / (10_000n + FIRST_BUY_FEE_BPS);
  let out = vt - (vs * vt) / (vs + net);
  out = (out * 998n) / 1000n;
  if (out > g.initial_real_token_reserves) out = g.initial_real_token_reserves;
  return { tokens: out, pctSupply: (Number(out) / Number(g.token_total_supply)) * 100 };
}

/** Tokens out for spending `lamports` (fees included) on a live curve. An estimate: the simulation is the truth. */
export function buyQuote(vq: bigint, vt: bigint, realTokens: bigint, lamports: bigint, feeBps = FIRST_BUY_FEE_BPS): bigint {
  const net = (lamports * 10_000n) / (10_000n + feeBps);
  const out = vt - (vq * vt) / (vq + net);
  return out > realTokens ? realTokens : out;
}

/** Lamports out for selling `amount` base units, after an estimated fee. */
export function sellQuote(vq: bigint, vt: bigint, amount: bigint, feeBps = FIRST_BUY_FEE_BPS): bigint {
  const gross = vq - (vq * vt) / (vt + amount);
  return (gross * (10_000n - feeBps)) / 10_000n;
}

export function feeRecipients(g: GlobalState): { recipients: string[]; buybacks: string[] } {
  let recipients = (g.fee_recipients ?? []).filter((x) => x !== SYSTEM);
  if (!recipients.length) recipients = [g.fee_recipient];
  const buybacks = (g.buyback_fee_recipients ?? []).filter((x) => x !== SYSTEM);
  if (!recipients.length || !buybacks.length) throw new Error("pump Global has no fee recipients (layout changed?)");
  return { recipients, buybacks };
}

/** PumpSwap pool a pump coin migrates to: index 0, created by the pump pool-authority PDA. */
export function canonicalPool(mint: string): string {
  const poolAuthority = pda(["pool-authority", pk(mint)], PUMP);
  return pda(["pool", Uint8Array.from([0, 0]), pk(poolAuthority), pk(mint), pk(WSOL)], PUMP_AMM);
}
