# Omni

Launch a pump.fun coin whose creator fees are split across up to 8 chains and paid out in each chain's own coin: real BTC on Bitcoin, ETH on Ethereum and its L2s, HYPE, BNB and SOL.

This repo is the launcher as a **CLI and TypeScript library**, for people and bots who want to launch from code instead of from [omnilaunchpad.fun](https://omnilaunchpad.fun). It builds the exact same transaction as the site.

```
omni launch --keypair ~/.config/solana/id.json --name "My Coin" --symbol MYC \
  --image ./logo.png \
  --split btc:50:bc1q...,sol:50:7xKX...
```

## Install

Node 20 or newer.

```
npm install -g github:Raw300DEV/omni
omni --help
```

Or as a library in your project: `npm install github:Raw300DEV/omni`.

## The CLI

```
omni launch --keypair <file> --name <text> --symbol <text> --split <list> (--image <file> | --uri <link>) [options]
omni chains
```

| Flag | |
|---|---|
| `--keypair` | A solana-keygen JSON file. It pays and signs, and it never leaves your machine. |
| `--name`, `--symbol` | Up to 32 and 13 bytes. |
| `--split` | `chain:percent:address`, comma separated. 1 to 8 chains, adding up to 100. |
| `--image` | PNG, JPEG, WebP or GIF, 1 MB at most. It is stored on IPFS with your metadata. |
| `--uri` | Your own metadata JSON link instead of `--image`. |
| `--description`, `--twitter`, `--telegram`, `--website` | Optional metadata. |
| `--dev-buy <sol>` | Buy in the same transaction, 0 to 2 SOL. |
| `--priority <sol>` | Priority fee, default 0.0001. |
| `--rpc <url>` | Default `https://solana-rpc.publicnode.com`. Bring your own for speed. |
| `--dry-run` | Build, simulate on mainnet and stop. Nothing is sent. It works from an empty wallet too. |
| `--json` | Machine-readable output for bots. |

Example with three chains and a dev buy:

```
omni launch --keypair dev.json --name "Example" --symbol EXMPL --image logo.png \
  --split btc:40:bc1qyourbtcaddress,arb:30:0xYourEvmAddress,sol:30:YourSolanaAddress \
  --dev-buy 0.1
```

## The library

```ts
import { readFileSync } from "node:fs";
import { launch } from "omnilaunch";

const r = await launch({
  secretKey: Uint8Array.from(JSON.parse(readFileSync("dev.json", "utf8"))),
  name: "Example",
  symbol: "EXMPL",
  image: readFileSync("logo.png"),
  split: [
    { chain: "btc", pct: 50, address: "bc1q..." },
    { chain: "sol", pct: 50, address: "7xKX..." },
  ],
  devBuySol: 0.1,
  rpc: "https://your-rpc.example",
});

console.log(r.mint, r.signature, r.links.receipts);
```

`launch()` returns the coin's address, the signature, the routes as locked on chain and links to pump.fun, the receipts page and Solscan. With `dryRun: true` it returns the simulation instead of sending.

## Chains

| Key | Chain | Paid in | Route |
|---|---|---|---|
| `btc` | Bitcoin | BTC | bridged |
| `eth` | Ethereum | ETH | bridged |
| `sol` | Solana | SOL | direct, no bridge |
| `hyperevm` | HyperEVM | HYPE | bridged |
| `elysium` | Elysium | HYPE | bridged |
| `bsc` | BNB Chain | BNB | bridged |
| `base` | Base (L2) | ETH | bridged |
| `hood` | Robinhood Chain (L2) | ETH | bridged |
| `arb` | Arbitrum (L2) | ETH | bridged |
| `op` | Optimism (L2) | ETH | bridged |
| `pol` | Polygon (L2) | POL | bridged |
| `scroll` | Scroll (L2) | ETH | bridged |

`omni chains` prints the list with the current bridge cost estimates.

## How a launch works

One Solana transaction, signed by you and by the new coin's key:

1. `pump.create_v2` creates the coin.
2. `pump_fees.create_fee_sharing_config` and `update_fee_shares_v2` lock the creator fee split. pump.fun's own fee sharing does the splitting, and nobody can edit the split afterwards.
3. A memo records where each share pays out (`chain:bps:vault:recipient`), and a 0-SOL transfer tags the Omni registry address so the payout keeper finds the coin.
4. Optionally, your dev buy.

Nobody claims by hand. The keeper claims each coin's fees automatically: every $100 accrued for the first $1,000, every $250 up to $6,000, then every $500. The Solana share goes straight to your Solana address. Each bridged share collects in a vault for that coin and chain. When a vault holds a full batch, the keeper bridges it to the chain's native coin at your address. If the bridge would cost more than 3%, the batch waits. Every payout has a receipt on Solana and on the destination chain: `https://omnilaunchpad.fun/receipts?mint=<your coin>`.

The full version covers keys, custody, who can do what, costs and the FAQ: **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**.

## Public API

Every Omni coin, split, claim and payout is readable as JSON, with no key and open to any website: `https://omnilaunchpad.fun/pad/index.json` and `/pad/<mint>.json`. The full reference is in **[docs/API.md](docs/API.md)**.

## What runs where

- **On your machine:** building, simulating, signing and sending. Your key is never sent anywhere.
- **omnilaunchpad.fun:** `POST /api/upload` stores your image and metadata on IPFS (skipped with `--uri`), and `POST /api/vaults` returns the payout vault addresses for a new coin.
- **The keeper:** it bridges the vault balances. This step is the one you trust Omni with, and every payout it makes is public on both chains.

The coin's address is a fresh random key, created in memory at launch time and used once.

## Safety

- Use a wallet made for launching, not your main wallet.
- Run `--dry-run` first. It simulates the exact transaction on mainnet.
- If a send reports "not confirmed", check the Solscan link before trying again.
- This is software, not financial advice. Most coins go to zero.

## License

MIT
