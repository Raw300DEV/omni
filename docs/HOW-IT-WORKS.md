# How Omni works

This document covers what happens when you launch, which keys exist, who can touch the creator fees, and how a payout reaches Bitcoin, Ethereum or any of the 12 chains. Where the chain enforces something, you don't have to trust us. Where it doesn't, this document says so.

Also on the site: https://omnilaunchpad.fun/how

1. [The launch](#1-the-launch-one-transaction-signed-once)
2. [Keys and wallets](#2-keys-and-wallets-what-is-created-and-who-holds-it)
3. [The locked split](#3-the-locked-split)
4. [Automatic claims](#4-fees-are-claimed-automatically)
5. [Payouts on other chains](#5-payouts-on-other-chains)
6. [Who can do what](#6-who-can-do-what)
7. [Costs](#7-costs)
8. [What you are trusting](#8-what-you-are-trusting-said-plainly)
9. [FAQ](#9-faq)

## 1. The launch: one transaction, signed once

You choose a name, ticker and picture, and up to 8 chains. Each chain gets a payout address and a percentage, and the percentages must add up to 100%. The site or the CLI builds one Solana transaction, simulates it on mainnet, shows you every instruction, and asks your wallet to sign once. The transaction runs these steps in order:

1. **`pump.create_v2`** creates your coin on pump.fun's normal bonding curve. The curve, the trading and the graduation are the same as for any pump.fun coin.
2. **`pump_fees.create_fee_sharing_config`** turns the coin's creator-fee receiver into a fee-sharing account. pump.fun's fee program owns it; you don't, and neither do we.
3. **`pump_fees.update_fee_shares_v2`** writes your split, one shareholder per chain with its share. pump.fun allows this exactly once per coin. After it runs, the admin is revoked and the split can never be changed.
4. **A memo** records each chain's share, its vault and your payout address on that chain (`OMNI1 chain:bps:vault:recipient …`). Your wallet signs it inside the same transaction, so nobody can post a different record for your coin later.
5. **A 0 SOL tag** to the Omni registry address lets the keeper find every Omni coin with one lookup. It moves nothing.
6. **Your dev buy**, if you chose one. This step is optional.

If any step fails, the whole transaction fails and no coin is created. A coin never exists without its split.

## 2. Keys and wallets: what is created, and who holds it

| Thing | What it is | Who holds it |
|---|---|---|
| Your wallet | Your own Phantom, Solflare or Backpack, or a keypair file if you launch from the CLI. **No new wallet is created for you.** It pays for the launch, signs it, and holds whatever your dev buy bought. | You. We never see your keys. |
| The coin's address (mint) | A fresh random keypair, made in your browser or in CLI memory. It co-signs the create and is then discarded. It is never ground ahead of time and never shown before the launch lands. | Nobody after launch. It has no power once the coin exists. |
| The fee-sharing account | An account of pump.fun's fee program, derived from the coin. After the launch it is the coin's creator on pump.fun, so every creator fee from every trade goes to it. | No private key. Only pump.fun's program rules move its funds. |
| Chain vaults (one per bridged chain) | For each chain other than Solana, the split pays a Solana vault address. Each vault key is derived from one Omni secret, your coin and the chain, so each coin and chain has its own vault. | **Omni (the keeper)**. See section 8. |
| Solana share | If you pick Solana, that shareholder is your own Solana address. | You. No vault and no bridge. |

## 3. The locked split

The split lives in pump.fun's own fee program, not in an Omni contract. Once `update_fee_shares_v2` has run, its admin is revoked. **Nobody can edit the chains or percentages after that: not you, not us, not anyone.** You can check this at any time on the coin's receipts page, which reads the shareholders straight from Solana.

The fee-sharing account is the coin's creator. So creator fees can only leave through pump.fun's `distribute_creator_fees`, which pays the shareholders in the recorded percentages.

## 4. Fees are claimed automatically

On a normal pump.fun coin, the creator has to come back, connect a wallet and claim. **An Omni coin has no claim button and no wallet to connect.** The keeper claims on a fixed schedule:

| Fees claimed so far on the coin | A claim runs every |
|---|---|
| The first $1,000 | $100 accrued |
| $1,000 to $6,000 | $250 accrued |
| After $6,000 | $500 accrued |

1. Every buy and every sell pays a creator fee into the coin's fee vault on pump.fun.
2. The keeper checks every Omni coin every 10 minutes and prices the fees at the live SOL price. When the next step on the schedule is reached, it runs `distribute_creator_fees` and pays the network fee itself.
3. The claim pays out in your percentages. **Your Solana share lands in your wallet** right away, and each other chain's share lands in its vault (section 5).
4. After the coin graduates, its PumpSwap creator fees are first swept into the same split (`transfer_creator_fees_to_pump`), so the schedule keeps running after the bond.

**Can someone else trigger a claim?** pump.fun's `distribute_creator_fees` is public. Anyone can run it on any coin, and no launchpad can turn that off. It can only pay the split on record, in its percentages, so an outside trigger just pays you early. It can never send the fees anywhere else.

## 5. Payouts on other chains

1. Each chain's vault collects SOL until it holds a full batch: 0.25 SOL for most chains, and 1 SOL for Bitcoin because Bitcoin's fixed costs need a bigger batch.
2. The keeper gets a live quote from a cross-chain bridge, either NEAR Intents 1Click or Relay. **If the bridge would take more than 3%, nothing is sent** and the batch waits to grow.
3. When the quote is acceptable, the keeper signs from the vault and the bridge delivers that chain's own coin to the payout address in your memo:
   - real BTC on Bitcoin
   - ETH on Ethereum or an L2
   - HYPE on HyperEVM
   - BNB on BNB Chain
   - POL on Polygon
4. Every payout gets **two public receipts**: the Solana transaction out of the vault, and the arrival on the other chain. Both are linked at `https://omnilaunchpad.fun/receipts?mint=<your coin>`.

## 6. Who can do what

| Action | You (creator) | Omni | Anyone else |
|---|---|---|---|
| Change the split | No | No | No |
| Trigger a claim (distribute) | Not needed, it's automatic | Yes, the keeper, on the schedule | Technically yes, and it can only pay your split |
| Take creator fees to a different address | No | No | No |
| Spend the Solana share | Yes, it's in your wallet | No | No |
| Sign for a chain vault (bridge its batch) | No | Yes, the keeper | No |
| Change your payout address on a chain | No, it's fixed in your launch memo | No, the keeper only pays the memo address | No |

## 7. Costs

- **Platform fee: 0.** Omni takes nothing from the launch and nothing from your fees.
- **Launch:** Solana network fees and account rent for the coin and its fee-sharing account, a few thousandths of a SOL. Plus your dev buy, if you choose one.
- **Claims:** automatic. The keeper pays the network fee.
- **Bridging:** the bridge's own fee, quoted live before every payout. It measures roughly 0.2% to 1.7% depending on the chain, and is never more than 3%. Solana is paid directly with no bridge.

## 8. What you are trusting, said plainly

pump.fun's programs on Solana enforce everything up to the vaults: the split, the percentages, and the rule that fees can only go to the shareholders.

**The bridged shares are custodial while they wait in a vault.** Omni holds the vault keys and runs the keeper that bridges them. You are trusting Omni to keep the keeper running and to pay the address in your memo. Everything the keeper does is public:
- vault balances
- each claim
- each payout, with both of its receipts

These are all on the receipts page and on chain.

If you want no custody at all, put 100% on Solana. Then every claim goes straight to your wallet and no Omni key is ever involved.

## 9. FAQ

**Do I need wallets on 8 chains?** You only need a receiving address on each chain you pick. You never need gas there.

**Can I add a chain later?** No. The split is final at launch, which is also why nobody can redirect it.

**What if I lose access to a payout address?** Payouts keep going to the address in your memo, so pick addresses you control.

**Can I launch without the website?** Yes. This repo's CLI and TypeScript library send the same single transaction from your terminal.

**Is it still pump.fun?** Yes. It's a normal pump.fun coin, traded on pump.fun and PumpSwap.

*Memecoin, no promises. Nothing here is financial advice.*
