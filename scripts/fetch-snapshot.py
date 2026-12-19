#!/usr/bin/env python3
"""Fetch a portfolio snapshot for Long Tail Wallet's example wallet.

Reads the example wallet's holdings from the Solana mainnet RPC
(getBalance + getTokenAccountsByOwner, Token + Token-2022 programs),
resolves token names via the DexScreener public API (Jupiter token
list as fallback), and prices everything
with the CoinGecko Pro API through the vault-backed helper (this script
never sees, prints or stores any API key). Writes data.json into the
repo root. The static site renders the snapshot first and only uses
live fetching as a background refresh, so visitors still see real data
even when the public API is flaky.

Example wallet: a real public wallet with diverse holdings, chosen
because the owner's own wallet is nearly empty (0.001 SOL). It is
labelled clearly as an example on the page — never presented as the
visitor's wallet.

Usage (from anywhere):
  python3 scripts/fetch-snapshot.py

Exit code: 0 on success; non-zero if a core step (RPC balances or the
SOL price) failed after retries, or if either token program failed
(anti-partial guard: incomplete data is never written). Prints exactly
one summary line.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone

HELPER = os.path.expanduser(
    "~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py"
)
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(REPO_ROOT, "data.json")

EXAMPLE_ADDRESS = "EHcege7dok1iYs7SxL2XzDPvhg6XzMVcx2V5SkMUurJP"
WSOL_MINT = "So11111111111111111111111111111111111111112"
TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
JUPITER_LIST = "https://token.jup.ag/all"

RPC_URLS = [
    # Primary: the only free endpoint that still serves indexed methods
    # (getTokenAccountsByOwner) without a key. publicnode now rejects
    # indexed requests ("Indexed requests require a personal token"), so
    # it is only a fallback for plain methods like getBalance.
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
]

STABLE_MINTS = {
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USDC",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": "USDT",
    "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB": "USD1",
    "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "PYUSD",
    "9mWRABuzbfA6xEFRF9e8T3RzUKwMSGmicsvfiNCS4Q1w": "USDH",
}

MAX_ATTEMPTS = 4
RETRY_DELAYS = (2, 5, 10)
CALL_TIMEOUT = 60


def fmt_usd(n):
    neg = n < 0
    n = abs(n)
    s = ""
    if n == 0:
        s = "$0"
    elif n >= 1e9:
        s = "$%.2fB" % (n / 1e9)
    elif n >= 1e6:
        s = "$%.2fM" % (n / 1e6)
    elif n >= 1e3:
        s = "$%s" % format(int(round(n)), ",")
    elif n >= 1:
        s = "$%.2f" % n
    elif n >= 0.01:
        s = "$%.2f" % n
    else:
        s = "$%.2g" % n
    return ("-$" + s[1:]) if neg else s


def fmt_pct(n):
    if n is None:
        return "—"
    return ("%+0.2f%%" % n)


def rpc(method, params):
    """Try each RPC endpoint; return the result or None.

    Uses curl, not urllib: this VM's egress proxy cuts Python urllib
    connections mid-response (IncompleteRead / RemoteDisconnected),
    while the same request via curl succeeds reliably (verified
    4 Des 2026: urllib failed on both endpoints, curl returned
    16 Token-2022 accounts 3/3 times on api.mainnet-beta).
    """
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    )
    for url in RPC_URLS:
        for attempt in range(MAX_ATTEMPTS):
            try:
                proc = subprocess.run(
                    ["curl", "-sS", "--max-time", "60", "-X", "POST", url,
                     "-H", "Content-Type: application/json", "-d", payload],
                    capture_output=True, text=True, timeout=70,
                )
                if proc.returncode != 0:
                    raise RuntimeError("curl exit %d: %s" % (
                        proc.returncode, proc.stderr.strip()[:200]))
                d = json.loads(proc.stdout)
                if "error" in d:
                    raise RuntimeError(d["error"].get("message", "rpc error"))
                return d["result"]
            except Exception:
                if attempt < MAX_ATTEMPTS - 1:
                    time.sleep(RETRY_DELAYS[attempt])
    return None


def helper(argv):
    """Run one CoinGecko helper command; return parsed JSON or None."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            proc = subprocess.run(
                [sys.executable, HELPER] + argv,
                capture_output=True,
                text=True,
                timeout=CALL_TIMEOUT,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            try:
                return json.loads(proc.stdout)
            except (json.JSONDecodeError, ValueError):
                pass
        if attempt < MAX_ATTEMPTS - 1:
            time.sleep(RETRY_DELAYS[attempt])
    return None


DEXSCREENER = "https://api.dexscreener.com/latest/dex/tokens/"


def fetch_meta(mints):
    """Token symbols/names for the given mints.

    Primary: DexScreener batch lookup (fast, covers actively traded
    tokens). Missing mints: CoinGecko Pro onchain token-info via the
    vault-backed helper (one call per mint). Last resort: the Jupiter
    token list. Unknown tokens render as truncated mints.
    """
    out = {}
    for i in range(0, len(mints), 30):
        chunk = mints[i:i + 30]
        try:
            req = urllib.request.Request(
                DEXSCREENER + ",".join(chunk),
                headers={"User-Agent": "LongTailWallet/1.0"},
            )
            with urllib.request.urlopen(req, timeout=30) as r:
                d = json.load(r)
            for p in d.get("pairs", []):
                # A mint can appear on either side of a pair (USDC/USDT
                # are usually the quote side), so check both.
                for side in ("baseToken", "quoteToken"):
                    bt = p.get(side) or {}
                    if bt.get("address") and bt.get("symbol") and bt["address"] not in out:
                        out[bt["address"]] = {
                            "symbol": bt["symbol"],
                            "name": bt.get("name") or bt["symbol"],
                        }
        except Exception:
            continue
    missing = [m for m in mints if m not in out and m != WSOL_MINT]
    for mint in missing:
        r = helper(["token-info", "--address", mint])
        try:
            attrs = (r or {}).get("data", {}).get("attributes", {})
            if attrs.get("symbol"):
                out[mint] = {"symbol": attrs["symbol"], "name": attrs.get("name") or attrs["symbol"]}
        except (AttributeError, TypeError):
            pass
        time.sleep(0.2)
    missing = [m for m in mints if m not in out and m != WSOL_MINT]
    if missing:
        try:
            req = urllib.request.Request(
                JUPITER_LIST, headers={"User-Agent": "LongTailWallet/1.0"}
            )
            with urllib.request.urlopen(req, timeout=30) as r:
                lst = json.load(r)
            if isinstance(lst, list):
                for t in lst:
                    if t.get("address") and t["address"] not in out and t.get("symbol"):
                        out[t["address"]] = {
                            "symbol": t["symbol"],
                            "name": t.get("name") or t["symbol"],
                        }
        except Exception:
            pass
    return out


def meta_for(meta, mint):
    m = meta.get(mint) or {}
    if m.get("symbol"):
        return {"symbol": m["symbol"], "name": m.get("name") or m["symbol"]}
    if mint == WSOL_MINT:
        return {"symbol": "SOL", "name": "Wrapped SOL"}
    return {"symbol": mint[:4] + "…" + mint[-4:], "name": "Unknown token"}


def build_summary(p):
    """Plain-language digest — mirrors app.js buildSummary exactly."""
    out = []
    out.append("This wallet is worth %s in total." % fmt_usd(p["totalValue"]))
    top = p["tokens"][0] if p["tokens"] else None
    if top and (top.get("value") or 0) > 0:
        share = (top["value"] / p["totalValue"] * 100) if p["totalValue"] > 0 else 0
        s = "The biggest holding is %s — about %d%% of the wallet." % (top["symbol"], round(share))
        if share >= 60:
            s += " Most of the money sits in one place, so if it falls, the whole wallet falls with it."
        elif share < 40:
            s += " The money is spread out, so no single token runs the wallet."
        out.append(s)
    if p["totalChangePct"] is not None:
        direction = "went up" if p["totalChangeUsd"] >= 0 else "went down"
        mover = None
        mover_usd = 0.0
        for t in p["tokens"]:
            if t.get("change") is not None and t.get("value"):
                c = t["value"] - (t["value"] / (1 + t["change"] / 100))
                if abs(c) > abs(mover_usd):
                    mover_usd = c
                    mover = t
        s2 = "In the last 24 hours it %s %s (%s)." % (
            direction, fmt_usd(abs(p["totalChangeUsd"])), fmt_pct(p["totalChangePct"]))
        if mover:
            s2 += " That is mostly because %s moved %s." % (mover["symbol"], fmt_pct(mover["change"]))
        out.append(s2)
    stable_value = sum(t["value"] for t in p["tokens"] if t.get("stable") and t.get("value"))
    if p["totalValue"] > 0 and stable_value / p["totalValue"] >= 0.15:
        out.append("About %d%% sits in stablecoins — digital dollars that stay near $1."
                   % round(stable_value / p["totalValue"] * 100))
    out.append("This wallet holds %d different token%s, including %.4f SOL (worth %s)." % (
        p["tokenCount"], "" if p["tokenCount"] == 1 else "s",
        p["solBalance"], fmt_usd(p["solBalance"] * p["solPrice"])))
    if p["unpriced"] > 0:
        out.append("We could not find a price for %d token%s right now, so they are not counted in the total." % (
            p["unpriced"], "" if p["unpriced"] == 1 else "s"))
    if p["dust"] > 0:
        out.append("%d tiny holding%s worth less than $1 each — small leftovers from past trades." % (
            p["dust"], " is" if p["dust"] == 1 else "s are"))
    return out[:6]


def main():
    fetched_at = datetime.now(timezone.utc).isoformat()
    failed = []

    # 1. Onchain balances.
    bal = rpc("getBalance", [EXAMPLE_ADDRESS])
    if bal is None or not isinstance(bal.get("value"), int):
        print("snapshot FAILED: could not read SOL balance for example wallet")
        return 1
    sol_native = bal["value"] / 1e9
    by_mint = {}
    for prog in (TOKEN_PROGRAM, TOKEN_2022_PROGRAM):
        res = rpc("getTokenAccountsByOwner",
                  [EXAMPLE_ADDRESS, {"programId": prog}, {"encoding": "jsonParsed"}])
        if res is None:
            failed.append("token accounts (%s)" % prog[:12])
            continue
        for a in res.get("value", []):
            try:
                info = a["account"]["data"]["parsed"]["info"]
                amt = float(info["tokenAmount"]["uiAmount"])
            except (KeyError, TypeError, ValueError):
                continue
            if not amt or amt <= 0:
                continue
            mint = info["mint"]
            if mint not in by_mint:
                by_mint[mint] = {"mint": mint, "balance": 0.0,
                                 "decimals": info["tokenAmount"]["decimals"]}
            by_mint[mint]["balance"] += amt
    holdings = list(by_mint.values())

    # Guard (3 Des 2026, disetujui Azka): kalau salah satu program token
    # gagal dibaca, JANGAN tulis data.json — data lengkap terakhir tetap
    # tayang, dan keluar non-zero supaya cron tidak push.
    if failed:
        print("snapshot FAILED: incomplete token accounts (%s) — not writing data.json"
              % ", ".join(failed))
        return 1

    # 2. Token names.
    meta = fetch_meta([h["mint"] for h in holdings])

    # 3. Prices (CoinGecko Pro via the vault-backed helper).
    sol = helper(["simple-price", "--ids", "solana"])
    if not sol or "solana" not in sol or sol["solana"].get("usd") is None:
        print("snapshot FAILED: could not fetch SOL price")
        return 1
    sol_price = float(sol["solana"]["usd"])
    sol_change = sol["solana"].get("usd_24h_change")
    sol_change = float(sol_change) if sol_change is not None else None

    mints = [h["mint"] for h in holdings if h["mint"] != WSOL_MINT]
    token_prices = {}
    for i in range(0, len(mints), 30):
        chunk = mints[i:i + 30]
        r = helper(["token-price", "--contract-addresses", ",".join(chunk)])
        if r:
            for k, v in r.items():
                token_prices[k] = {
                    "usd": float(v.get("usd", 0) or 0),
                    "change": (float(v["usd_24h_change"])
                               if v.get("usd_24h_change") is not None else None),
                }

    # 4. Build the portfolio (same shape app.js buildPortfolio makes).
    tokens = []
    total_value = 0.0
    total_change_usd = 0.0
    unpriced = 0
    dust = 0
    wsol_balance = 0.0
    for h in holdings:
        if h["mint"] == WSOL_MINT:
            wsol_balance += h["balance"]
            continue
        m = meta_for(meta, h["mint"])
        pr = token_prices.get(h["mint"])
        price = pr["usd"] if pr else None
        change = pr["change"] if pr else None
        value = (h["balance"] * price) if (price is not None and price > 0) else None
        if value is None:
            unpriced += 1
        else:
            total_value += value
            if change is not None:
                total_change_usd += value - (value / (1 + change / 100))
            if value < 1:
                dust += 1
        tokens.append({
            "mint": h["mint"], "symbol": m["symbol"], "name": m["name"],
            "balance": h["balance"], "decimals": h["decimals"],
            "price": price, "change": change, "value": value,
            "stable": h["mint"] in STABLE_MINTS,
        })
    sol_balance = sol_native + wsol_balance
    sol_value = sol_balance * sol_price
    total_value += sol_value
    if sol_change is not None:
        total_change_usd += sol_value - (sol_value / (1 + sol_change / 100))
    tokens.append({
        "mint": "SOL", "symbol": "SOL", "name": "Solana", "balance": sol_balance,
        "decimals": 9, "price": sol_price, "change": sol_change,
        "value": sol_value, "stable": False, "native": True,
    })
    tokens.sort(key=lambda t: (t["value"] or 0), reverse=True)
    prev_total = total_value - total_change_usd
    total_change_pct = (total_change_usd / prev_total * 100) if prev_total > 0 else None

    portfolio = {
        "address": EXAMPLE_ADDRESS,
        "fetchedAt": fetched_at,
        "solBalance": sol_balance,
        "solPrice": sol_price,
        "solChange": sol_change,
        "tokens": tokens,
        "totalValue": total_value,
        "totalChangeUsd": total_change_usd,
        "totalChangePct": total_change_pct,
        "tokenCount": len([t for t in tokens if (t.get("value") or 0) > 0 or t["balance"] > 0]),
        "unpriced": unpriced,
        "dust": dust,
        "failed": failed,
    }
    portfolio["summary"] = build_summary(portfolio)

    # Atomic write.
    fd, tmp_path = tempfile.mkstemp(dir=REPO_ROOT, prefix="data.json.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(portfolio, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, DATA_PATH)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    top = tokens[0] if tokens else {}
    print(
        "snapshot fetchedAt={} total={} change24h={} ({}) tokens={} priced={} unpriced={} top={} failed={}".format(
            fetched_at, fmt_usd(total_value), fmt_usd(total_change_usd),
            fmt_pct(total_change_pct), len(tokens),
            len(tokens) - unpriced, unpriced,
            top.get("symbol", "—"),
            ",".join(failed) if failed else "none",
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
