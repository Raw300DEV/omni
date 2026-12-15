#!/usr/bin/env node
// omni: launch a pump.fun coin whose creator fees pay out on every chain, from the command line.
import { readFileSync } from "node:fs";
import { CHAINS, DEFAULT_API, DEFAULT_RPC, launch, parseSplit } from "./launch.js";

const HELP = `omni launch: create a pump.fun coin with its creator fee split across chains

  omni launch --keypair ~/.config/solana/id.json --name "Name" --symbol TICK \\
    --image ./logo.png --split btc:50:bc1q...,sol:50:7xKX... [options]

Required
  --keypair <file>     solana-keygen JSON file (64 numbers). Pays and signs. Never leaves this machine.
  --name <text>        up to 32 bytes
  --symbol <text>      up to 13 bytes
  --split <list>       chain:percent:address, comma separated, 1 to 8 chains, adding up to 100
  --image <file> | --uri <https://...>   image to upload (PNG/JPEG/WebP/GIF, 1 MB max) or your own metadata link

Options
  --description <text>  --twitter <url>  --telegram <url>  --website <url>
  --dev-buy <sol>      buy in the same transaction, 0 to 2 (default 0)
  --priority <sol>     priority fee (default 0.0001)
  --rpc <url>          default ${DEFAULT_RPC}
  --api <url>          default ${DEFAULT_API}
  --dry-run            build, simulate and sign, then stop. Nothing is sent.
  --json               print the result as JSON

Chains
${CHAINS.map((c) => `  ${c.key.padEnd(9)} ${c.name.padEnd(16)} paid in ${c.coin}${c.l2 ? " (L2)" : ""}`).join("\n")}
`;

function args(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) out[k] = true;
    else { out[k] = v; i++; }
  }
  return out;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "launch" && cmd !== "chains") { process.stdout.write(HELP); process.exit(cmd ? 1 : 0); }
  if (cmd === "chains") { for (const c of CHAINS) console.log(`${c.key}\t${c.name}\t${c.coin}\t${c.bridge === "direct" ? "direct" : "~" + c.feePct + "% bridge"}`); return; }
  const a = args(rest);
  const need = (k: string): string => { const v = a[k]; if (typeof v !== "string") throw new Error(`--${k} is required (omni launch --help)`); return v; };
  if (a.help) { process.stdout.write(HELP); return; }
  const kp = JSON.parse(readFileSync(need("keypair").replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || "~"), "utf8"));
  const r = await launch({
    secretKey: Uint8Array.from(kp),
    name: need("name"), symbol: need("symbol"),
    uri: typeof a.uri === "string" ? a.uri : undefined,
    image: typeof a.image === "string" ? readFileSync(a.image) : undefined,
    description: a.description as string | undefined, twitter: a.twitter as string | undefined, telegram: a.telegram as string | undefined, website: a.website as string | undefined,
    split: parseSplit(need("split")),
    devBuySol: typeof a["dev-buy"] === "string" ? Number(a["dev-buy"]) : 0,
    priorityLamports: typeof a.priority === "string" ? BigInt(Math.round(Number(a.priority) * 1e9)) : undefined,
    rpc: typeof a.rpc === "string" ? a.rpc : undefined,
    api: typeof a.api === "string" ? a.api : undefined,
    dryRun: !!a["dry-run"],
    log: a.json ? undefined : (l) => console.error(l),
  });
  if (a.json) { console.log(JSON.stringify({ mint: r.mint, signature: r.signature, sent: r.sent, uri: r.uri, routes: r.routes, links: r.links }, null, 2)); return; }
  console.log(r.sent ? `\nLaunched: ${r.mint}` : `\nDry run OK, nothing sent. The coin would have been ${r.mint}`);
  for (const x of r.routes) console.log(`  ${x.chain.padEnd(9)} ${(x.bps / 100).toFixed(2).padStart(6)}%  -> ${x.recipient}`);
  if (r.sent) console.log(`\n  pump.fun  ${r.links.pump}\n  receipts  ${r.links.receipts}\n  tx        ${r.links.solscan}`);
}

main().catch((e) => { console.error("\n" + (e instanceof Error ? e.message : String(e))); process.exit(1); });
