// Launch a pump.fun coin whose creator fees are split across chains, from your own keypair.
//
// Everything that touches your key happens here, on your machine: the transaction is built from
// the same code as omnilaunchpad.fun, simulated on mainnet, signed locally and sent to the RPC you
// pick. Two things are asked of omnilaunchpad.fun, and neither ever sees a key:
//   POST /api/upload  your image and text, stored on IPFS (skip it by passing your own metadata URI)
//   POST /api/vaults  the payout vault per bridged chain for this coin (Solana is paid directly)
import { ed25519 } from "@noble/curves/ed25519.js";
import { b58decode, b58encode, b64encode } from "./chain/bytes.js";
import { addressProblem, chainByKey, CHAINS, splitProblem, type Route } from "./chain/omni.js";
import { buildLaunch, DEFAULT_PRIORITY_LAMPORTS, type LaunchPlan } from "./chain/plan.js";
import { feeRecipients, sharingConfig } from "./chain/pump.js";
import { getBalance, getGlobal, latestBlockhash, simulate, standInPayer, type Rpc, type SimResult } from "./chain/read.js";
import { wire } from "./chain/tx.js";

export const DEFAULT_API = "https://omnilaunchpad.fun";
export const DEFAULT_RPC = "https://solana-rpc.publicnode.com";
/** Every launch tags this public address with a 0-SOL transfer, so the payout keeper finds it. */
export const OMNI_REGISTRY = "CHKJmUiYFEqbhkJSgewBCiTndivTVeEHFVnx8WavAZXW";
export { CHAINS };

export interface SplitInput {
  /** Chain key: btc, eth, sol, hyperevm, elysium, bsc, base, hood, arb, op, pol, scroll. */
  chain: string;
  /** Share in percent (may have decimals, e.g. 33.33). All shares must add up to 100. */
  pct: number;
  /** Who gets paid on that chain: bc1…/1…/3… for btc, 0x… for EVM chains, a Solana address for sol. */
  address: string;
}

export interface LaunchOptions {
  /** 64-byte Solana secret key (the array in a solana-keygen JSON file). Pays and signs. */
  secretKey: Uint8Array;
  name: string;
  symbol: string;
  /** Your own metadata JSON link (https:// or ipfs://). Or pass `image` and it is uploaded for you. */
  uri?: string;
  image?: Uint8Array;
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  split: SplitInput[];
  /** SOL to buy in the same transaction (0 to 2). */
  devBuySol?: number;
  priorityLamports?: bigint;
  rpc?: string;
  api?: string;
  /** Build, simulate, sign, stop. Nothing is sent. */
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface LaunchResult {
  mint: string;
  signature: string | null;
  sent: boolean;
  uri: string;
  routes: Route[];
  simulation: SimResult;
  plan: LaunchPlan;
  links: { pump: string; receipts: string; solscan: string | null };
}

export function rpcClient(url: string): Rpc {
  return async (method, params) => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      const j: any = await res.json();
      if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
      return j.result;
    }
    throw new Error(`${method}: the RPC endpoint kept refusing (rate limited). Try --rpc with your own endpoint.`);
  };
}

/** Percent shares -> basis points that add up to exactly 10,000 (rounding goes to the largest share). */
export function toBps(split: SplitInput[]): number[] {
  const bps = split.map((s) => Math.round(s.pct * 100));
  const diff = 10_000 - bps.reduce((a, b) => a + b, 0);
  if (Math.abs(diff) > split.length) return bps; // a real mismatch: splitProblem reports it
  const big = bps.indexOf(Math.max(...bps));
  bps[big]! += diff;
  return bps;
}

/** Parse "btc:50:bc1…,sol:50:7xK…" (chain:percent:address, comma separated). */
export function parseSplit(s: string): SplitInput[] {
  return s.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [chain, pct, ...rest] = part.split(":");
    const address = rest.join(":");
    if (!chain || !pct || !address) throw new Error(`"${part}" should look like chain:percent:address`);
    return { chain: chain.toLowerCase(), pct: Number(pct), address };
  });
}

async function postJson(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const j: any = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${new URL(url).pathname}: ${j?.error || "HTTP " + res.status}`);
  return j;
}

export async function launch(o: LaunchOptions): Promise<LaunchResult> {
  const log = o.log ?? (() => {});
  const api = (o.api ?? DEFAULT_API).replace(/\/+$/, "");
  const rpc = rpcClient(o.rpc ?? DEFAULT_RPC);
  if (o.secretKey.length !== 64) throw new Error("The keypair must be 64 bytes (a solana-keygen JSON file).");
  const user = b58encode(o.secretKey.slice(32));
  if (b58encode(ed25519.getPublicKey(o.secretKey.slice(0, 32))) !== user) throw new Error("The keypair's public half does not match its secret half.");

  // 1. The split, checked the same way the site checks it.
  const bps = toBps(o.split);
  for (const s of o.split) {
    const c = chainByKey(s.chain);
    if (!c) throw new Error(`Unknown chain "${s.chain}". Use one of: ${CHAINS.map((x) => x.key).join(", ")}`);
    const p = addressProblem(c, s.address);
    if (p) throw new Error(`${c.name}: ${p}`);
  }
  const problem = splitProblem(o.split.map((s, i) => ({ chain: s.chain, bps: bps[i]! })));
  if (problem) throw new Error(problem);

  // 2. A fresh random coin address, made here and never shown anywhere before the launch.
  const mintSecret = ed25519.utils.randomSecretKey();
  const mint = b58encode(ed25519.getPublicKey(mintSecret));

  // 3. Metadata: your link, or an upload of your image.
  let uri = o.uri?.trim() ?? "";
  if (!uri) {
    if (!o.image) throw new Error("Pass an image (it is uploaded for you) or your own metadata URI.");
    log("Uploading the image and metadata to IPFS…");
    const up = await postJson(api + "/api/upload", { image: Buffer.from(o.image).toString("base64"), name: o.name, symbol: o.symbol, description: o.description ?? "", twitter: o.twitter ?? "", telegram: o.telegram ?? "", website: o.website ?? "" });
    uri = up.metadataUri;
  }

  // 4. A payout vault for each bridged chain of this coin.
  const bridged = o.split.filter((s) => chainByKey(s.chain)!.bridge !== "direct").map((s) => s.chain);
  let vaults: Record<string, string> = {};
  if (bridged.length) {
    log("Asking for the payout vaults…");
    vaults = (await postJson(api + "/api/vaults", { mint, chains: bridged })).vaults ?? {};
  }
  const routes: Route[] = o.split.map((s, i) => {
    const direct = chainByKey(s.chain)!.bridge === "direct";
    const vault = direct ? s.address : vaults[s.chain];
    if (!vault) throw new Error(`No payout vault for ${s.chain}.`);
    return { chain: s.chain, bps: bps[i]!, recipient: s.address, vault };
  });

  // 5. Build the one transaction: create + lock the split + tag the registry [+ dev buy].
  const devBuy = BigInt(Math.round((o.devBuySol ?? 0) * 1e9));
  const g = await getGlobal(rpc);
  const { recipients, buybacks } = feeRecipients(g);
  const pick = <T,>(a: T[]): T => a[Math.floor(Math.random() * a.length)]!;
  const { blockhash, lastValidBlockHeight } = await latestBlockhash(rpc);
  const plan = buildLaunch({
    user, mint, name: o.name, symbol: o.symbol, uri, devBuyLamports: devBuy, priorityLamports: o.priorityLamports ?? DEFAULT_PRIORITY_LAMPORTS,
    blockhash, format: "v1", global: g, feeRecipient: pick(recipients), buyback: pick(buybacks), omni: { routes, registry: OMNI_REGISTRY },
  });
  const tx = plan.txs[0]!;

  // 6. Simulate with your wallet as the payer before anything is signed. A dry run from an empty
  //    wallet simulates the same transaction with a funded stand-in payer instead (never signed).
  const bal = await getBalance(rpc, user);
  const needed = devBuy + plan.feeLamports + 30_000_000n;
  let simBytes = tx.unsigned;
  let simPayer = user;
  if (o.dryRun && bal < needed) {
    simPayer = await standInPayer(rpc, g, needed + 1_000_000_000n);
    simBytes = buildLaunch({ user: simPayer, mint, name: o.name, symbol: o.symbol, uri, devBuyLamports: devBuy, priorityLamports: o.priorityLamports ?? DEFAULT_PRIORITY_LAMPORTS, blockhash, format: "v1", global: g, feeRecipient: pick(recipients), buyback: pick(buybacks), omni: { routes, registry: OMNI_REGISTRY } }).txs[0]!.unsigned;
    log(`Wallet ${user} has ${(Number(bal) / 1e9).toFixed(4)} SOL, not enough to launch: simulating with a stand-in payer.`);
  } else log(`Wallet ${user} has ${(Number(bal) / 1e9).toFixed(4)} SOL. Simulating…`);
  const sim = await simulate(rpc, simBytes, [simPayer, sharingConfig(mint)]);
  if (!sim.ok) throw new Error(`Simulation failed: ${sim.errText ?? "unknown error"}\n${sim.logs.slice(-6).join("\n")}`);
  log(`Simulation OK (${sim.units ?? "?"} compute units, ${tx.unsigned.length} bytes).`);

  // 7. Sign locally: your key and the new coin's key.
  const keys: Record<string, Uint8Array> = { [user]: o.secretKey.slice(0, 32), [mint]: mintSecret };
  const sigs = tx.signers.map((s) => {
    const k = keys[s];
    if (!k) throw new Error(`The transaction wants a signature from ${s}, which is not yours or the coin's.`);
    return ed25519.sign(tx.message, k);
  });
  const signed = wire(tx.message, sigs);
  const signature = b58encode(sigs[0]!);
  const links = { pump: `https://pump.fun/coin/${mint}`, receipts: `${api}/receipts?mint=${mint}`, solscan: null as string | null };
  if (o.dryRun) return { mint, signature: null, sent: false, uri, routes, simulation: sim, plan, links };

  // 8. Send, then wait for it to land or for the blockhash to expire (never resend blindly).
  log("Sending…");
  await rpc("sendTransaction", [b64encode(signed), { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
  links.solscan = `https://solscan.io/tx/${signature}`;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = (await rpc("getSignatureStatuses", [[signature], { searchTransactionHistory: false }]))?.value?.[0];
    if (st?.err) throw new Error(`The transaction landed but failed: ${JSON.stringify(st.err)} (${links.solscan})`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) break;
    // getEpochInfo, not getBlockHeight: some public endpoints answer getBlockHeight with the slot.
    const ep = await rpc("getEpochInfo", [{ commitment: "confirmed" }]).catch(() => null);
    const height = ep && ep.blockHeight < ep.absoluteSlot ? ep.blockHeight : 0;
    if (height > lastValidBlockHeight) throw new Error(`Not confirmed before the blockhash expired. Check ${links.solscan} before trying again.`);
  }
  return { mint, signature, sent: true, uri, routes, simulation: sim, plan, links };
}

export { b58decode };
