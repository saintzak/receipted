# Receipted

**A read-only Solana wallet risk agent where every number has a receipt.**

Receipted measures how much of a wallet you can actually sell, then backs each figure with a receipt: every number on screen is a stored API response plus a calculation, and a separate verifier re-derives all of them offline and rebuilds the whole report from those responses. If a number cannot be traced, or anything in the report differs from what the responses produce, the report is rejected.

Built for the CoinGecko Long Tail Hackathon (AI Agents track). Data provided by [CoinGecko](https://www.coingecko.com).

![Report](docs/report-dark.png)

## Why it exists

Portfolio tools show what you hold. Almost none tell you what you could **exit**. A $671M SOL position does not sell for $671M: at a 2% loss limit, the recorded demo wallet can sell about $5M of it in one go. Receipted measures that with real Jupiter quotes against the Coingecko price, checks it against a policy you set, and refuses to state any figure it cannot prove.

An AI agent that reports numbers is only useful if you can trust them. So the agent never writes a number: it writes a sentence with placeholders, and a verifier fills them from facts that point at stored responses.

## Quickstart

Requires Node.js 22 or newer. No dependencies to install.

```bash
git clone https://github.com/saintzak/receipted.git && cd receipted
npm run replay        # CLI report from recorded real responses, no key, no network
npm run ui            # web UI at http://127.0.0.1:4310 (use "Recorded demo")
npm test              # unit, adversarial and server tests
```

Live mode (any public Solana address) needs your own Coingecko key with access to the on-chain wallet endpoints (Analyst plan or the hackathon key):

```bash
cp .env.example .env          # then set COINGECKO_API_KEY
npm run agent -- <solana-wallet-address>
npm run ui                    # choose "Live wallet"; a live run takes 1 to 2 minutes
```

`.env` is git-ignored. The key stays on the server and is never written to a receipt, a report or the browser. `npm run scan` fails if a key-shaped string appears in any file.

`ANTHROPIC_API_KEY` in `.env.example` is **optional** and only enables free-text questions in "Ask Receipted" (model `claude-opus-5-5` at low effort; set `RECEIPTED_MODEL` to change it). Everything else, including four built-in questions, works without it. The free-text path is tested with a scripted model only; it has not been run against the live API in this repository.

## What you see

| | |
|---|---|
| Hero sentence | "Selling one token at a time, you can exit $X within 2% max loss": the largest single sale per measured token, each measured on its own (tokens that share a pool, such as SOL and staked SOL, are not additive) |
| Exit liquidity curve | Loss versus sell size per token. Every dot is a real Jupiter quote and a verified fact |
| Positions and safety | Per-token sellable amount, share, days to exit (from Coingecko volume), top-10 holder share, flags |
| Policy sliders | Your limits (single-asset cap, stablecoin floor, minimum sellable share, holder concentration). Recorded mode re-runs instantly |
| Receipt drawer | Click any number: calculation inputs, the exact API request, status, time, SHA-256, field pointer and raw body |
| Download proof | One self-contained file (report plus every stored response). `npm run verify -- receipted-proof.json` re-derives every number offline, no key or network |
| Changes since the last run | When a run follows another of the same wallet (a policy change, or a fresh live run), the breaches card lists which breaches cleared or are new |
| Anchor on Solana | Optional: proves the report hash existed at a given slot, using a Memo you sign yourself |
| Try to cheat the report | Forge a number (with or without recomputing the report hash) and watch the verifier reject it |
| Ask Receipted | Questions answered only with verified facts; answers with invented numbers, advice or predictions are withheld |

![Receipt drawer](docs/receipt-drawer.png)
![Forged number rejected](docs/tamper-caught.png)
![Ask Receipted withholding an answer](docs/ask-withheld.png)

*The withheld answer in this screenshot comes from a scripted test model in `scripts/e2e.mjs` that deliberately invents a number, to show the gate; it is not a real model reply.*

## How the Coingecko API is used

Coingecko data is the product, not decoration. All requests use the Pro base URL with the `x-cg-pro-api-key` header, and every response, failed ones included, is stored raw as a receipt with its SHA-256.

| Endpoint | Feeds | Where the receipt shows up |
|---|---|---|
| `GET /onchain/wallets/{address}/balances?networks=solana` | Holdings, USD values, prices, decimals, raw balances (the base of every number) | Almost every chip |
| `GET /coins/markets?category=usd-stablecoin` and `liquid-staking-tokens` | Group membership: which holdings are stablecoins or staked SOL, proven by coin id in two receipts | Exposure groups, stablecoin floor |
| `GET /onchain/networks/solana/tokens/{mint}` | USDC price and decimals, the reference for every quote | Loss percentages |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Token safety: GeckoTerminal score, top-10 holder share, holder count, mint and freeze authority, honeypot flag | Safety table, red-flag breaches |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | One-day trading volume per token (days-to-exit estimate) and token icons (decorative) | Days to exit, icons |

Loss on exit is measured **against the Coingecko price**, not against the router's own price: `loss = 1 - (USDC received) / (amount sold x Coingecko price)`. Losses are shown with two decimals rounded up, so a sale just over a 2.00% limit reads 2.01%, never 2.00%.

Days to exit = position value / (one-day volume x the share of daily volume you choose, default 10%, a policy slider). Volume is what Coingecko reports for the on-chain pools it tracks, so a token that trades mostly elsewhere (for example a staked token redeemed at its issuer) looks thin; the figure is rounded up to a tenth of a day, and above one year the report says "over 365 days" instead. If a wallet holds both native SOL and wrapped SOL, each is compared with the same SOL volume, so their days are not additive. It is a rough guide to how long a big exit would take, not a quote: a seller of that size moves the price, and the measured sellable amount above stays the hard number.

A token Jupiter has no route for counts as measured with nothing sellable and raises a breach; a quote that failed for another reason (rate limit, outage) is named in the report and left out of the totals.

## How Solana is used

- Wallets, SPL tokens and native SOL are read through Coingecko's Solana on-chain endpoints.
- Exit liquidity is measured with live quotes from Jupiter's public quote API (`lite-api.jup.ag/swap/v1/quote`) for token to USDC on Solana. Quotes only: the project never builds, signs or sends a transaction, and never touches a wallet.
- Native SOL is quoted as wrapped SOL; USD stablecoins are not measured (selling USDC for USDC is meaningless).

Optional anchoring: the UI shows a Memo text (`receipted:v1:<report hash>`). You send it from your own wallet (devnet is free) and paste the transaction signature back; Receipted reads the transaction over public RPC and confirms the memo matches. It never holds a key, signs or sends anything. The read path was checked against real devnet and mainnet Memo transactions; a matching anchor needs your own signed transaction.

## How the verifier works

The report is a bundle of **facts**. A fact is one of: a field read from a stored response (pointer into the raw body), a count, one of your policy values, or a named calculation over other facts. The narrative may contain numbers only as `{{fN}}` placeholders.

`npm run verify -- fixtures/whale-demo` (or a downloaded proof file) runs two independent checks offline.

**Per-number rules.** Every fact is re-derived from the stored raw responses:

1. Placeholders resolve, and no numeral in any script (ASCII, full-width, Arabic-Indic, fractions) appears outside one.
2. Every stored response still matches its SHA-256.
3. Field values equal the stored body (raw on-chain amounts digit for digit, since they can exceed 2^53); calculations reproduce; displays re-render from values; policy values come from your policy, not from anywhere else.
4. Exposure groups contain exactly their qualifying members.
5. Exit claims: the sellable size is within your limit, the next tested size breaks it, "all sellable" means the whole balance was quoted.
6. Trading depth: each volume is read from that token's own record in a stored multi-token response (wrapped SOL for native SOL), and the share and days are built from that position, that volume and your volume-share setting.
7. The breach list equals a recomputation from your policy; the rebalance proposal covers every overweight asset with the right inputs.
8. The bundle hash matches. It covers the report time too.

**Re-execution.** The whole report is rebuilt from the stored responses alone (same wallet, policy and time, same deterministic code) and must match exactly: every section, label, list, sentence, chart point and icon. So nothing can be left out, relabelled, reworded or added, even by someone who recomputes the hash. Every request the rebuild makes must have its own stored answer. Failed requests are stored too (status and body, or status 0 when nothing came back), so removing a response cannot make a token look "not checked" and hide its red flags. Response times must fall within thirty minutes after the report start, and the policy must be complete, correctly typed and free of unknown settings.

Every forgery found during three independent reviews (hiding a breach, swapping two tokens' results, pointing the headline at another number, forging a policy value, sneaking a full-width number into the text, leaving out a response, re-dating the report, and more) is a regression test in `test/forgery.test.mjs` and `test/reverify.test.mjs`. Another test changes each of the report's facts one at a time and requires the verifier to reject every change.

Token names are untrusted (anyone can mint a token called `{{f1}}`), so they are stripped of braces, markup, control characters and invisible text-direction marks before they reach the report; a token whose symbol has no letter is named by its address.

### What the proof does and does not show

It shows that every number and sentence is exactly what the stored responses produce under your policy, and that none of those responses changed after the report was made. It does **not** show that the stored responses really came from Coingecko and Jupiter: neither signs its responses, so someone who fabricates both the responses and the report can make a consistent pair. Each stored response keeps its request URL and time, so anyone with a key can re-fetch it and compare (prices will have moved). Anchoring the report hash on Solana (below) proves when the report existed, not where its data came from. Because the report time is inside the hash, an anchored report cannot be re-dated; an unanchored one can be, by someone who rewrites every timestamp and recomputes the hash.

## Exit liquidity: method and limits

For each of the largest non-stablecoin positions the agent quotes the full balance into USDC. If the loss is above your limit it steps down by 4x until a size passes, then bisects until the passing and failing sizes are within 20% (at most 10 quotes). The report states the largest size within your limit and the next tested size that breaks it.

Limits, stated plainly:
- A quote is a snapshot. It says nothing about how fast liquidity returns between sales, so multi-sale plans are an estimate.
- Only the largest positions (default six) are measured; the rest are summarized from the stored balances.
- Top-10 holder share includes liquidity pools and treasuries, and mint authority on issuer tokens (for example liquid staking tokens) is often legitimate. The report says so beside the flag.
- Wallet and holder endpoints require a plan that includes them. The recorded demo exists so anyone can run the project without one.
- The tool reports and drafts. Nothing in it is financial advice, and the rebalance proposal is a draft for a human to review.

## Watch mode

```bash
npm run watch -- <solana-wallet-address>                 # one run: baseline, or comparison with the saved one
npm run watch -- <solana-wallet-address> --every 30      # repeat every 30 minutes, stop with Ctrl+C
npm run watch -- <solana-wallet-address> --every 30 --runs 4   # four runs, then stop
```

The interval is between 10 minutes and one week; `--runs` needs `--every`. Each cycle is a normal live run (about 10 Coingecko and up to about 60 Jupiter requests) that must pass the full verifier.

- The first run saves a baseline in `watch/<wallet>/last.json`. Later runs print which breaches are NEW or CLEARED since it and how the sellable amount moved, using the displays of each run's own verified facts. A change of your policy since the baseline is called out.
- A run that fails (for example a rate limit on the wallet request) is logged as failed and the watch goes on. A report that fails the verifier is logged and never compared.
- A run that could not check some tokens (a failed quote or safety lookup) lists their breaches as NOT CHECKED rather than CLEARED, does not compare the sellable total, and does not replace the baseline. When a later run checks them again they show as CHECKED, not NEW.
- The baseline is rejected and restarted if it belongs to another wallet or no longer matches its own hash.

Alerts go to the terminal and to `watch/<wallet>/alerts.log`; the last five reports are kept in `watch/<wallet>/reports`. Nothing is sent anywhere. Needs your Coingecko key, like any live run.

## Recorded demo

`fixtures/` holds real responses recorded on 2 Dec 2026 for two public wallets (Coingecko and Jupiter): `whale-demo`, a $1.8B wallet, and `meme-treasury`, a $3.3M wallet holding two meme tokens that can barely be sold within the limit. `npm run replay` and "Recorded demo" in the UI answer every request from those files with their original timestamps, so the report hash is reproducible. In replay mode the loss limit is fixed to the recorded 2% (only those quotes exist); other policy limits can change freely. A change that would need an unrecorded quote stops with a clear message.

Record your own with `npm run record -- <report-dir> <name>` after a live run.

## Project layout

```
src/agent.mjs          one run: collect, facts, narrative, verify, write bundle
src/cg/ src/jup/       Coingecko and Jupiter clients (retries, receipts)
src/analysis/          exposure groups, exit search, safety, breaches, icons
src/verify/            verifier and CLI
src/ask.mjs            answer gate and preset questions
src/watch.mjs          watch mode: repeat runs, report breaches that appear or clear
src/server.mjs public/ web UI (zero dependencies)
test/                  unit, adversarial and server tests; scripts/e2e.mjs is the browser test
```

Browser test: `npm run e2e` needs `playwright-core` (set `PLAYWRIGHT_CORE` to its folder) and Chrome.

## Roadmap

- A draft proposal for a Squads multisig (never signed or sent by this project).

## Credits and license

Market data: [CoinGecko](https://www.coingecko.com). Swap quotes: Jupiter. Started on 2 Dec 2026 during the hackathon window. MIT license, see [LICENSE](LICENSE).
