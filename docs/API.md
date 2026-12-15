# Omni public API

Read every Omni coin, its locked split, its claims and every payout from your own app, bot or dashboard. No key, no sign-up, and any website can read it.

Also on the site: https://omnilaunchpad.fun/developers

## Base URL

```
https://omnilaunchpad.fun
```

All responses are JSON:
- SOL amounts are numbers in SOL, not lamports.
- USD amounts are numbers in US dollars.
- Times are ISO 8601, in UTC.

The keeper refreshes the data files after each pass, about every 10 minutes.

## Endpoints

| Method | Path | Returns |
|---|---|---|
| GET | `/pad/index.json` | Every Omni coin, totals, and the latest launches and payouts |
| GET | `/pad/{mint}.json` | One coin: its split, vaults, claims, payouts and receipts |
| POST | `/api/vaults` | The payout vault addresses for a new coin (used at launch) |
| POST | `/api/upload` | Stores a coin's image and metadata on IPFS (used at launch) |

The two GET files are static and cached at the edge, and any website may read them (CORS `*`). The two POST endpoints are for servers, bots and the CLI. A browser on another website gets a `403`, so call them from your backend.

## Every coin

```
GET /pad/index.json
```

```json
{
  "updated": "2026-12-15T05:26:39Z",
  "totals": { "coins": 12, "paid_usd": 4310.55, "payouts": 37 },
  "coins": [
    { "mint": "7xKq…pump", "chains": ["btc", "eth", "sol"], "pct": [50, 30, 20],
      "paid_usd": 812.4, "payouts": 6, "added": "2026-12-15T02:10:00Z" }
  ],
  "recent": [
    { "kind": "launch", "ts": "…", "mint": "7xKq…pump", "chains": ["btc", "eth", "sol"], "sol_url": "https://solscan.io/tx/…" },
    { "kind": "payout", "ts": "…", "mint": "7xKq…pump", "chain": "btc", "sym": "BTC", "sol": 1.02, "out": "0.00071",
      "usd_out": 55.2, "fee_pct": 1.4, "status": "SUCCESS", "sol_url": "https://solscan.io/tx/…", "dest_urls": ["https://mempool.space/tx/…"] }
  ]
}
```

*Example values.*

## One coin

```
GET /pad/{mint}.json
```

```json
{
  "mint": "7xKq…pump",
  "creator": "9fQe…",
  "launch_tx": "5Ztk…",
  "routes": [
    { "chain": "btc", "sym": "BTC", "chain_name": "Bitcoin", "pct": 50,
      "recipient": "bc1q…", "vault": "F32u…",
      "vault_sol": 0.64, "batch_sol": 1.0, "next_pct": 64, "in_flight": false,
      "paid_out": 0.00213, "paid_usd": 166.1, "paid_sol": 3.05, "payouts": 3 }
  ],
  "claims": { "claimed_usd": 1250.0, "claimed_sol": 22.7, "next_claim_every_usd": 250 },
  "stats": { "paid_usd": 812.4, "payouts": 6, "chains": 3, "avg_fee_pct": 0.9, "distributed_sol": 22.7 },
  "feed": ["…each claim and payout, newest first, with sol_url and dest_urls…"],
  "split_url": "https://solscan.io/account/…",
  "pump_url": "https://pump.fun/coin/7xKq…pump"
}
```

- `routes` holds one entry per chain in the locked split.
- `next_pct` is how full that chain's vault is toward its next payout batch.
- `claims.next_claim_every_usd` is the coin's current step on the [automatic claim schedule](HOW-IT-WORKS.md#4-fees-are-claimed-automatically): 100, 250 or 500.
- A `404` means the coin isn't an Omni coin, or the keeper hasn't picked it up yet.

> **Trust the chain, not the file.** These files are a convenient summary. Every split, claim and payout in them links to its transaction. The split itself can always be read straight from pump.fun's fee program on Solana, at `split_url`.

## Launching from code

The [CLI and TypeScript library](../README.md) in this repo run the same single launch transaction as the site. They build, simulate and sign it on your own machine, so your key never leaves it.

```
npm install -g github:Raw300DEV/omni

omni launch --keypair ./launch-wallet.json \
  --name "Your Coin" --symbol YOUR \
  --split btc:50:bc1q…,eth:30:0x8a…,sol:20:7xKq… \
  --image ./pfp.png --dev-buy 0.1 --dry-run
```

- **`--split`** takes entries of the form `chain:percent:payout-address`. Separate them with commas. Use 1 to 8 chains, with percentages adding up to 100.
- **`omni chains`** lists the chain keys.
- **`--dry-run`** simulates the exact transaction on mainnet and sends nothing. Run it first.

The CLI calls the two POST endpoints:

```
POST /api/vaults   {"mint": "<new mint>", "chains": ["btc", "eth"]}
  → {"vaults": {"btc": "F32u…", "eth": "58a3…"}}

POST /api/upload   {"image": "<base64, 1 MB max>", "name": "Your Coin", "symbol": "YOUR",
                    "description": "…", "twitter": "…", "telegram": "…", "website": "…"}
  → {"metadataUri": "https://…", "imageUri": "https://…"}
```

If your metadata is already hosted, pass `--uri` and the upload is skipped. Solana needs no vault, because a Solana share is paid straight to your address.

## Limits

| Calls | Limit per IP |
|---|---|
| `/pad/*.json` | None beyond fair use, served from the edge cache |
| `POST /api/vaults` | 30 per minute |
| `POST /api/upload` | 6 per minute, plus daily caps |

Over a limit, the API answers `429` with a `Retry-After` header. Identify coins by mint address, never by name or ticker, because names can repeat.

*Memecoin, no promises. Nothing here is financial advice.*
