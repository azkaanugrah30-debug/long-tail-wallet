# Long Tail Wallet — What Is In This Wallet?

**Track:** Consumer Apps — Long Tail Hackathon (CoinGecko API × Superteam)

Long Tail Wallet is a friendly Solana wallet viewer for people new to
crypto. It answers one question in plain words: **what does this wallet
hold, and what is it worth?**

> Who it is for: a crypto beginner who just received SOL or tokens and
> wants to know what they own and what it is worth — without installing
> an app, signing in, or learning any jargon.

Paste any Solana wallet address and the page shows, in plain language:
the total value in US dollars, what changed in the last 24 hours (and
what that means), the biggest holdings, and every token in the wallet
with its price and 24-hour change. A plain-language digest ("Your
wallet in plain words") explains the numbers sentence by sentence —
that summary is the heart of this entry, written the way a weekly
wallet digest would read.

> Honesty note: this is a **portfolio viewer**, not an AI and not a
> trading app. It only *looks* at public wallet data. It never asks for
> a seed phrase or private key, and it can never move funds.
>
> The example wallet is a **real public wallet** on Solana (address
> `EHcege7dok1iYs7SxL2XzDPvhg6XzMVcx2V5SkMUurJP`), chosen because the
> owner's own wallet holds almost nothing (0.001 SOL). It is labelled
> clearly as an example on the page — it is never presented as the
> visitor's wallet, and its holdings are real onchain data, not made up.

## What it shows

- **Total value** in USD, with a one-line "what this means" underneath.
- **24-hour change** in dollars and percent, with a one-line "what this
  means" underneath.
- **Plain-language digest** — 4–6 sentences written from the live
  numbers: biggest holding and its share, what moved the total today,
  how much sits in stablecoins, how many tokens the wallet holds.
- **Where the money sits** — allocation bars for the biggest holdings.
- **Everything in the wallet** — every token with balance, price,
  value, and 24-hour change; each token links to Solscan.
- **Read-only, always** — a visible note that the page only reads
  public data and never asks for a seed phrase.

## How it works

```
Solana mainnet RPC ──> scripts/fetch-snapshot.py ──> data.json
(getBalance + getTokenAccountsByOwner)   (every 10 min)   (repo root)
   CoinGecko Pro API ──^  (prices + 24h change, via the
   secure-vault helper)   DexScreener/GeckoTerminal for
                          token names/symbols
Static site (index.html + app.js + styles.css) ────────┘
   renders data.json first, then refreshes the example
   wallet live in the background (public Solana RPC +
   public CoinGecko API). If the live refresh fails, the
   snapshot stays on screen with a note.
   Any address the visitor pastes is looked up live the
   same way — no snapshot needed.
```

- `data.json` — the example wallet's latest portfolio: `address`,
  `fetchedAt`, `totalValue`, `totalChangeUsd`, `totalChangePct`,
  `tokens[]` (symbol, name, balance, price, 24h change, value),
  `summary[]` (the plain-language digest), `unpriced`, `dust`.
- Prices and 24-hour changes come from the **CoinGecko API** — they
  drive the whole product (total, change, every token row). Token
  names/symbols come from DexScreener and GeckoTerminal.
- Wallet contents come from the **Solana mainnet RPC** — the page
  shows the wallet address, a "read from Solana mainnet" line, and a
  Solscan link for the wallet and every token.
- The site works without an API key (public endpoints). The snapshot
  script uses the CoinGecko Pro key only through the vault-backed
  helper — the key is never in this repo (see `.env.example`).

## Run it yourself

No build step, no backend, no dependencies beyond Python 3 (standard
library only) for the snapshot script.

```bash
git clone https://github.com/azkaanugrah30-debug/long-tail-wallet.git
cd long-tail-wallet
python3 -m http.server 8000
```

Then open <http://localhost:8000> in any browser. (Opening
`index.html` directly from the folder also works.)

To refresh the example-wallet snapshot:

```bash
python3 scripts/fetch-snapshot.py
```

Exit 0 on success (prints one summary line); non-zero only if the
Solana RPC balances or the SOL price failed after retries. Schedule it
every 10 minutes (cron) so `data.json` stays fresh.

## Project structure

```
index.html            Light, warm consumer layout: lookup first, digest,
                      total + change (each with a "what this means" line),
                      allocation bars, holdings table
app.js                Snapshot-first rendering, live lookup (RPC +
                      CoinGecko public API), plain-language summary,
                      friendly empty/invalid/offline states
styles.css            Cream/amber consumer theme (not a dark dashboard)
data.json             Latest example-wallet portfolio (scripts/fetch-snapshot.py)
scripts/fetch-snapshot.py  Wallet snapshot: RPC + CoinGecko Pro + names
screenshots/          Real rendered screenshots of the working app
.env.example          No secrets live here — key stays in the secure vault
```

## How CoinGecko API is used

Prices and 24-hour changes for every token come from the CoinGecko API —
they drive the total value, the 24-hour change, and every token row. The
snapshot script fetches them from the CoinGecko Pro API every 10 minutes
(via the secure-vault helper); the site itself refreshes from the public
CoinGecko API.

## How Solana is used

Wallet contents come from the Solana mainnet RPC (`getBalance` +
`getTokenAccountsByOwner`). The page reads any Solana address — paste one
or try the example — and shows a Solscan link for the wallet and every
token. It only ever looks at a wallet; it never asks for a seed phrase
or private key.

## Data

Market data by [CoinGecko API](https://www.coingecko.com/en/api). Built for
the Long Tail Hackathon (CoinGecko API × Superteam), Consumer Apps track.
Wallet data is read live from Solana mainnet, with links to
[Solscan](https://solscan.io/) for verification. Not financial advice —
do your own research.
