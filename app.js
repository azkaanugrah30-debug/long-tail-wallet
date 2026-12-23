/* Long Tail Wallet — a friendly Solana wallet viewer for people new to crypto.
   Static site, no backend. The example wallet's portfolio is produced by
   scripts/fetch-snapshot.py (Solana RPC + CoinGecko Pro API, every 10 min)
   and written to data.json; this page renders that snapshot first, then
   refreshes live in the background from the public Solana RPC and the
   public CoinGecko API. If the live refresh fails, the snapshot stays on
   screen. Any wallet address the visitor pastes is looked up live the
   same way (RPC token accounts + CoinGecko prices).

   Judge lens for this track: could someone new to crypto use it without
   help? So every number gets a plain-words explanation, there is no
   jargon anywhere, and the whole page is one flow: paste an address,
   see the answer. The plain-language digest ("Your wallet in plain
   words") is the heart of the entry.

   Endpoints used (live, no key):
   - Solana RPC getBalance + getTokenAccountsByOwner (Token + Token-2022)
   - CoinGecko public /simple/price?ids=solana
   - CoinGecko public /simple/token_price/solana?contract_addresses=...
   - DexScreener public API for token names/symbols (batch lookup)
*/
(function () {
  'use strict';

  var API_PUBLIC = 'https://api.coingecko.com/api/v3';
  var RPC_URLS = [
    'https://api.mainnet-beta.solana.com',
    'https://solana-rpc.publicnode.com'
  ];
  var DEXSCREENER = 'https://api.dexscreener.com/latest/dex/tokens/';
  var GECKO_TOKEN = 'https://api.geckoterminal.com/api/v2/networks/solana/tokens/';
  var CACHE_KEY = 'ltw_cache_v1';
  var CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  var META_KEY = 'ltw_meta_v1';
  var META_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  var SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000; // data.json valid for 60 min

  var EXAMPLE_ADDRESS = 'EHcege7dok1iYs7SxL2XzDPvhg6XzMVcx2V5SkMUurJP';
  var WSOL_MINT = 'So11111111111111111111111111111111111111112';
  var TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  var TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  var STABLE_MINTS = {
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
    'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB': 'USD1',
    '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': 'PYUSD',
    '9mWRABuzbfA6xEFRF9e8T3RzUKwMSGmicsvfiNCS4Q1w': 'USDH'
  };

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function fmtUsd(n) {
    n = num(n);
    if (n === 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (n >= 1) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (n >= 0.01) return '$' + n.toFixed(2);
    return '$' + n.toPrecision(2);
  }
  function fmtPrice(n) {
    n = num(n);
    if (n === 0) return '—';
    if (n >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toPrecision(3);
  }
  function fmtPct(n) {
    if (n == null || isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + num(n).toFixed(2) + '%';
  }
  function fmtInt(n) { return Math.round(num(n)).toLocaleString('en-US'); }
  function fmtCompact(n) {
    n = num(n);
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return fmtInt(n);
  }
  function fmtClock(ts) {
    try { return new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
  }
  function shortAddr(a) {
    a = String(a || '');
    return a.length > 12 ? a.slice(0, 4) + '…' + a.slice(-4) : a;
  }
  function isValidAddress(a) {
    return typeof a === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.trim());
  }

  /* ---------- network ---------- */
  function fetchJSON(url, opts, retries) {
    var attempt = 0;
    function tryOnce() {
      return fetch(url, opts).then(function (r) {
        if (!r.ok) {
          var e = new Error('HTTP ' + r.status);
          e.status = r.status;
          throw e;
        }
        return r.json();
      }).catch(function (e) {
        if (attempt < (retries == null ? 2 : retries) && (e.status === 401 || e.status === 429 || e.status === 500 || e.status === 502 || e.status === 503 || !e.status)) {
          attempt++;
          return new Promise(function (res) { setTimeout(res, 800 * attempt); }).then(tryOnce);
        }
        throw e;
      });
    }
    return tryOnce();
  }

  function rpcCall(method, params) {
    var i = 0;
    function tryEndpoint() {
      var body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params });
      return fetch(RPC_URLS[i], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body })
        .then(function (r) {
          if (!r.ok) throw new Error('RPC HTTP ' + r.status);
          return r.json();
        })
        .then(function (j) {
          if (j.error) throw new Error('RPC: ' + (j.error.message || 'error'));
          return j.result;
        })
        .catch(function (e) {
          i++;
          if (i < RPC_URLS.length) return tryEndpoint();
          throw e;
        });
    }
    return tryEndpoint();
  }

  /* ---------- token metadata (DexScreener batch lookup) ---------- */
  var metaCache = null;
  function loadMetaCache() {
    if (metaCache) return metaCache;
    try {
      var raw = localStorage.getItem(META_KEY);
      if (raw) {
        var c = JSON.parse(raw);
        if (c && (Date.now() - c.ts) < META_TTL_MS && c.map) { metaCache = c.map; return metaCache; }
      }
    } catch (e) { /* storage blocked */ }
    metaCache = {};
    return metaCache;
  }
  function saveMetaCache() {
    try { localStorage.setItem(META_KEY, JSON.stringify({ ts: Date.now(), map: metaCache })); } catch (e) { /* storage full/blocked */ }
  }
  function getTokenMeta(mints, baseMap) {
    // Start from what we already know (e.g. the snapshot's names for the
    // example wallet), then fill gaps from DexScreener, then from the
    // public GeckoTerminal token endpoint (capped: 12 calls).
    var map = loadMetaCache();
    Object.keys(baseMap || {}).forEach(function (k) {
      if (!map[k]) map[k] = baseMap[k];
    });
    var missing = (mints || []).filter(function (m) { return m && m !== WSOL_MINT && !map[m]; });
    if (missing.length === 0) return Promise.resolve(map);
    var chunks = [];
    for (var i = 0; i < missing.length; i += 30) chunks.push(missing.slice(i, i + 30));
    var seq = Promise.resolve();
    chunks.forEach(function (ch) {
      seq = seq.then(function () {
        return fetchJSON(DEXSCREENER + encodeURIComponent(ch.join(',')), {}, 1).then(function (j) {
          (j.pairs || []).forEach(function (p) {
            // A mint can appear on either side of a pair (USDC/USDT are
            // usually the quote side), so check both.
            ['baseToken', 'quoteToken'].forEach(function (side) {
              var bt = p[side] || {};
              if (bt.address && bt.symbol && !map[bt.address]) {
                map[bt.address] = { symbol: bt.symbol, name: bt.name || bt.symbol };
              }
            });
          });
        }).catch(function () { /* leave missing as unknown */ });
      });
    });
    return seq.then(function () {
      var stillMissing = (mints || []).filter(function (m) { return m && m !== WSOL_MINT && !map[m]; }).slice(0, 12);
      var chain = Promise.resolve();
      stillMissing.forEach(function (mint) {
        chain = chain.then(function () {
          return fetchJSON(GECKO_TOKEN + encodeURIComponent(mint), {}, 1).then(function (j) {
            var a = (j.data || {}).attributes || {};
            if (a.symbol) map[mint] = { symbol: a.symbol, name: a.name || a.symbol };
          }).catch(function () { /* leave unknown */ });
        });
      });
      return chain.then(function () { saveMetaCache(); return map; });
    });
  }
  function metaFor(map, mint) {
    var m = (map && map[mint]) || null;
    if (m && m.symbol) return { symbol: m.symbol, name: m.name || m.symbol, decimals: (m.decimals == null ? 6 : m.decimals), logoURI: m.logoURI || '' };
    if (mint === WSOL_MINT) return { symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, logoURI: '' };
    return { symbol: shortAddr(mint), name: 'Unknown token', decimals: 6, logoURI: '' };
  }

  /* ---------- prices (CoinGecko public) ---------- */
  function getSolPrice() {
    return fetchJSON(API_PUBLIC + '/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true', {}, 2)
      .then(function (j) {
        var s = (j && j.solana) || {};
        return { usd: num(s.usd), change: (s.usd_24h_change == null ? null : num(s.usd_24h_change)) };
      });
  }
  function getTokenPrices(mints) {
    var out = {};
    var chunks = [];
    var clean = mints.filter(function (m) { return m && m !== WSOL_MINT; });
    for (var i = 0; i < clean.length; i += 30) chunks.push(clean.slice(i, i + 30));
    var seq = Promise.resolve();
    chunks.forEach(function (ch) {
      seq = seq.then(function () {
        var url = API_PUBLIC + '/simple/token_price/solana?contract_addresses=' + encodeURIComponent(ch.join(',')) + '&vs_currencies=usd&include_24hr_change=true';
        return fetchJSON(url, {}, 2).then(function (j) {
          Object.keys(j || {}).forEach(function (k) {
            var v = j[k] || {};
            out[k] = { usd: num(v.usd), change: (v.usd_24h_change == null ? null : num(v.usd_24h_change)) };
          });
        });
      });
    });
    return seq.then(function () { return out; });
  }

  /* ---------- onchain balances ---------- */
  function getWalletBalances(address) {
    return rpcCall('getBalance', [address]).then(function (bal) {
      var sol = (bal && typeof bal.value === 'number') ? bal.value / 1e9 : 0;
      var programs = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM];
      var seq = Promise.resolve([]);
      programs.forEach(function (prog) {
        seq = seq.then(function (acc) {
          return rpcCall('getTokenAccountsByOwner', [address, { programId: prog }, { encoding: 'jsonParsed' }])
            .then(function (res) { return acc.concat((res && res.value) || []); })
            .catch(function () { return acc; });
        });
      });
      return seq.then(function (accounts) {
        var byMint = {};
        accounts.forEach(function (a) {
          try {
            var info = a.account.data.parsed.info;
            var amt = parseFloat(info.tokenAmount.uiAmount);
            if (!amt || amt <= 0) return;
            var mint = info.mint;
            if (!byMint[mint]) byMint[mint] = { mint: mint, balance: 0, decimals: info.tokenAmount.decimals };
            byMint[mint].balance += amt;
          } catch (e) { /* skip malformed account */ }
        });
        return { sol: sol, tokens: Object.keys(byMint).map(function (k) { return byMint[k]; }) };
      });
    });
  }

  /* ---------- portfolio model ---------- */
  function buildPortfolio(address, balances, solPrice, tokenPrices, meta) {
    var tokens = [];
    var totalValue = 0, totalChangeUsd = 0, unpriced = 0, dust = 0;
    var wsolBalance = 0; // wrapped SOL counts as SOL — one row, not two
    balances.tokens.forEach(function (t) {
      if (t.mint === WSOL_MINT) { wsolBalance += t.balance; return; }
      var m = metaFor(meta, t.mint);
      var price = null, change = null;
      if (tokenPrices[t.mint]) { price = tokenPrices[t.mint].usd; change = tokenPrices[t.mint].change; }
      var value = (price != null && price > 0) ? t.balance * price : null;
      if (value == null) { unpriced++; }
      else {
        totalValue += value;
        if (change != null) totalChangeUsd += value - (value / (1 + change / 100));
        if (value < 1) dust++;
      }
      tokens.push({
        mint: t.mint, symbol: m.symbol, name: m.name, balance: t.balance,
        decimals: t.decimals, price: price, change: change, value: value,
        stable: !!STABLE_MINTS[t.mint]
      });
    });
    var solBalance = balances.sol + wsolBalance;
    var solValue = solBalance * solPrice.usd;
    totalValue += solValue;
    if (solPrice.change != null) totalChangeUsd += solValue - (solValue / (1 + solPrice.change / 100));
    tokens.push({
      mint: 'SOL', symbol: 'SOL', name: 'Solana', balance: solBalance,
      decimals: 9, price: solPrice.usd, change: solPrice.change, value: solValue,
      stable: false, native: true
    });
    tokens.sort(function (a, b) { return (b.value || 0) - (a.value || 0); });
    var prevTotal = totalValue - totalChangeUsd;
    var totalChangePct = prevTotal > 0 ? (totalChangeUsd / prevTotal) * 100 : null;
    var p = {
      address: address, fetchedAt: new Date().toISOString(),
      solBalance: solBalance, solPrice: solPrice.usd, solChange: solPrice.change,
      tokens: tokens, totalValue: totalValue,
      totalChangeUsd: totalChangeUsd, totalChangePct: totalChangePct,
      tokenCount: tokens.filter(function (t) { return (t.value || 0) > 0 || t.balance > 0; }).length,
      unpriced: unpriced, dust: dust
    };
    p.summary = buildSummary(p);
    return p;
  }

  function buildSummary(p) {
    var out = [];
    out.push('This wallet is worth ' + fmtUsd(p.totalValue) + ' in total.');
    var top = p.tokens[0];
    if (top && (top.value || 0) > 0) {
      var share = p.totalValue > 0 ? (top.value / p.totalValue) * 100 : 0;
      var s = 'The biggest holding is ' + top.symbol + ' — about ' + Math.round(share) + '% of the wallet.';
      if (share >= 60) s += ' Most of the money sits in one place, so if it falls, the whole wallet falls with it.';
      else if (share < 40) s += ' The money is spread out, so no single token runs the wallet.';
      out.push(s);
    }
    if (p.totalChangePct != null) {
      var dir = p.totalChangeUsd >= 0 ? 'went up' : 'went down';
      var mover = null, moverUsd = 0;
      p.tokens.forEach(function (t) {
        if (t.change != null && t.value) {
          var c = t.value - (t.value / (1 + t.change / 100));
          if (Math.abs(c) > Math.abs(moverUsd)) { moverUsd = c; mover = t; }
        }
      });
      var s2 = 'In the last 24 hours it ' + dir + ' ' + fmtUsd(Math.abs(p.totalChangeUsd)) + ' (' + fmtPct(p.totalChangePct) + ').';
      if (mover) s2 += ' That is mostly because ' + mover.symbol + ' moved ' + fmtPct(mover.change) + '.';
      out.push(s2);
    }
    var stableValue = 0;
    p.tokens.forEach(function (t) { if (t.stable && t.value) stableValue += t.value; });
    if (p.totalValue > 0 && stableValue / p.totalValue >= 0.15) {
      out.push('About ' + Math.round((stableValue / p.totalValue) * 100) + '% sits in stablecoins — digital dollars that stay near $1.');
    }
    out.push('This wallet holds ' + p.tokenCount + ' different token' + (p.tokenCount === 1 ? '' : 's') + ', including ' + p.solBalance.toFixed(4) + ' SOL (worth ' + fmtUsd(p.solBalance * p.solPrice) + ').');
    if (p.unpriced > 0) out.push('We could not find a price for ' + p.unpriced + ' token' + (p.unpriced === 1 ? '' : 's') + ' right now, so they are not counted in the total.');
    if (p.dust > 0) out.push(p.dust + ' tiny holding' + (p.dust === 1 ? ' is' : 's are') + ' worth less than $1 each — small leftovers from past trades.');
    return out.slice(0, 6);
  }

  /* ---------- rendering ---------- */
  var currentSource = ''; // 'snapshot' | 'live' | 'cache'
  var currentPortfolio = null;

  function setStatus(text, kind) {
    var el = $('statusBar');
    el.textContent = text;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  function showNotice(title, text, opts) {
    opts = opts || {};
    $('noticeCard').hidden = false;
    $('noticeTitle').textContent = title;
    $('noticeText').textContent = text;
    $('noticeRetry').hidden = !opts.retry;
    $('noticeExample').hidden = !opts.example;
    ['digestCard', 'totalCard', 'allocCard', 'holdingsCard'].forEach(function (id) { $(id).hidden = true; });
  }
  function hideNotice() { $('noticeCard').hidden = true; }

  function renderPortfolio(p, source) {
    currentPortfolio = p;
    currentSource = source;
    hideNotice();
    $('viewingAddr').textContent = 'Showing wallet ' + p.address;
    $('solscanWalletLink').href = 'https://solscan.io/account/' + encodeURIComponent(p.address);
    $('solChip').textContent = 'SOL ' + fmtPrice(p.solPrice);
    $('lastUpdated').textContent = 'Last updated: ' + fmtClock(Date.parse(p.fetchedAt));
    $('cacheState').textContent = source === 'snapshot' ? 'snapshot from ' + fmtClock(Date.parse(p.fetchedAt)) : source === 'live' ? 'live data from Solana + CoinGecko' : 'cached data';

    // digest (the heart)
    var dl = $('digestList');
    dl.innerHTML = '';
    p.summary.forEach(function (s) {
      var li = document.createElement('li');
      li.textContent = s;
      dl.appendChild(li);
    });
    $('digestCard').hidden = false;

    // total + change + what-it-means lines
    if (p.totalValue == null) {
      $('totalValue').textContent = '—';
      $('totalMeans').textContent = 'We could not get prices right now, so we cannot work out the total yet. The token list below still shows what the wallet holds.';
    } else {
      $('totalValue').textContent = fmtUsd(p.totalValue);
      $('totalMeans').textContent = 'That is the total value of everything in this wallet right now, in US dollars.';
    }
    var ch = $('totalChange');
    if (p.totalChangePct == null) {
      ch.textContent = '—';
      ch.className = 'change-value flat';
      $('changeMeans').textContent = 'We could not work out the 24-hour change right now — prices were not available.';
    } else {
      var up = p.totalChangeUsd >= 0;
      ch.textContent = (up ? '+' : '−') + fmtUsd(Math.abs(p.totalChangeUsd)) + '  (' + fmtPct(p.totalChangePct) + ')';
      ch.className = 'change-value ' + (p.totalChangeUsd === 0 ? 'flat' : up ? 'up' : 'down');
      $('changeMeans').textContent = up
        ? 'That means the wallet gained value in the last 24 hours — if you had checked yesterday, it would have been worth less.'
        : 'That means the wallet lost value in the last 24 hours — if you had checked yesterday, it would have been worth more.';
    }
    var top = p.tokens[0];
    $('quickFacts').innerHTML =
      '<div class="fact"><strong>' + p.tokenCount + '</strong>different tokens</div>' +
      '<div class="fact"><strong>' + p.solBalance.toFixed(4) + ' SOL</strong>worth ' + fmtUsd(p.solBalance * p.solPrice) + '</div>' +
      '<div class="fact"><strong>' + esc(top ? top.symbol : '—') + '</strong>biggest holding' + (top && p.totalValue > 0 ? ' (' + Math.round((top.value / p.totalValue) * 100) + '%)' : '') + '</div>';
    $('totalCard').hidden = false;

    // allocation bars (top 5 + everything else)
    var bars = $('allocBars');
    bars.innerHTML = '';
    var shown = p.tokens.filter(function (t) { return (t.value || 0) > 0; }).slice(0, 5);
    var shownSum = 0;
    shown.forEach(function (t) { shownSum += t.value; });
    var rest = p.totalValue - shownSum;
    shown.forEach(function (t) {
      var pct = p.totalValue > 0 ? (t.value / p.totalValue) * 100 : 0;
      var row = document.createElement('div');
      row.className = 'alloc-row';
      row.innerHTML = '<span class="sym">' + esc(t.symbol) + '</span>' +
        '<span class="bar"><i style="width:' + Math.max(pct, 1.5).toFixed(1) + '%"></i></span>' +
        '<span class="pct">' + pct.toFixed(1) + '%</span>';
      bars.appendChild(row);
    });
    if (rest > 0.5) {
      var pctR = (rest / p.totalValue) * 100;
      var rowR = document.createElement('div');
      rowR.className = 'alloc-row other';
      rowR.innerHTML = '<span class="sym">Everything else</span>' +
        '<span class="bar"><i style="width:' + Math.max(pctR, 1.5).toFixed(1) + '%"></i></span>' +
        '<span class="pct">' + pctR.toFixed(1) + '%</span>';
      bars.appendChild(rowR);
    }
    $('allocCard').hidden = false;

    // holdings table
    var body = $('holdingsBody');
    body.innerHTML = '';
    p.tokens.forEach(function (t) {
      var tr = document.createElement('tr');
      var link = t.native
        ? 'https://solscan.io/account/' + encodeURIComponent(p.address)
        : 'https://solscan.io/token/' + encodeURIComponent(t.mint);
      var bal = t.native
        ? t.balance.toFixed(4)
        : (t.balance >= 1000 ? fmtCompact(t.balance) : t.balance.toLocaleString('en-US', { maximumFractionDigits: 4 }));
      var priceCell = t.price != null ? fmtPrice(t.price) : '<span class="na">Price not available</span>';
      var valueCell = t.value != null ? fmtUsd(t.value) : '<span class="na">—</span>';
      var chCell = t.change == null ? '<span class="na">—</span>'
        : '<span class="' + (t.change >= 0 ? 'up' : 'down') + '">' + fmtPct(t.change) + '</span>';
      tr.innerHTML = '<td><a class="tok-name" href="' + esc(link) + '" target="_blank" rel="noopener">' + esc(t.symbol) + '</a>' +
        '<span class="tok-sub">' + esc(t.name) + '</span></td>' +
        '<td class="num">' + esc(bal) + '</td>' +
        '<td class="num">' + priceCell + '</td>' +
        '<td class="num">' + valueCell + '</td>' +
        '<td class="num">' + chCell + '</td>';
      body.appendChild(tr);
    });
    $('holdingsCount').textContent = '· ' + p.tokenCount + ' tokens';
    $('holdingsCard').hidden = false;
  }

  /* ---------- flows ---------- */
  function lookupLive(address, opts) {
    opts = opts || {};
    var background = !!opts.background; // background refresh: never hide
    // the snapshot with a notice — just return null and let the caller
    // warn in the status bar.
    setStatus('Looking up ' + shortAddr(address) + ' on Solana…', '');
    return getWalletBalances(address).then(function (balances) {
      var isEmpty = balances.tokens.length === 0 && balances.sol < 0.01;
      if (isEmpty) {
        if (background) return null;
        showNotice(
          'This wallet looks empty.',
          'We read this wallet on Solana mainnet and found no tokens and almost no SOL (less than 0.01 SOL). It may be a brand-new wallet, or the address may be mistyped — double-check it and try again.',
          { example: true }
        );
        setStatus('That wallet looks empty — no tokens found. Data: Solana mainnet', 'warn');
        return null;
      }
      var mints = balances.tokens.map(function (t) { return t.mint; });
      var baseMap = {};
      if (currentPortfolio && currentPortfolio.tokens) {
        currentPortfolio.tokens.forEach(function (t) {
          if (t.mint && t.mint !== 'SOL' && t.name !== 'Unknown token') {
            baseMap[t.mint] = { symbol: t.symbol, name: t.name };
          }
        });
      }
      return getTokenMeta(mints, baseMap).then(function (meta) {
        return getSolPrice().then(function (solPrice) {
          return getTokenPrices(mints).then(function (prices) {
            var p = buildPortfolio(address, balances, solPrice, prices, meta);
            renderPortfolio(p, 'live');
            setStatus('Showing live data for ' + shortAddr(address) + ' — read from Solana mainnet, prices by CoinGecko API.', 'ok');
            try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), portfolio: p })); } catch (e) { /* storage full/blocked */ }
            return p;
          }).catch(function () {
            // Prices failed but balances are real.
            if (background) return null;
            var p = buildPortfolio(address, balances, { usd: 0, change: null }, {}, meta);
            p.totalValue = null;
            p.totalChangeUsd = null;
            p.totalChangePct = null;
            p.summary = ['We could read this wallet on Solana, but CoinGecko prices are not answering right now, so we cannot show values yet. The list below still shows what the wallet holds — try again in a moment for prices.'];
            renderPortfolio(p, 'live');
            setStatus('We could read the wallet on Solana, but CoinGecko prices are not answering right now — values are hidden until prices come back.', 'warn');
            return p;
          });
        });
      });
    }).catch(function (e) {
      if (background) return null;
      showNotice(
        'Solana is not answering right now.',
        'We tried to read this wallet on Solana mainnet, but the network did not answer. Your money is safe — this is just a connection problem. Please try again in a moment.',
        { retry: true, example: true }
      );
      setStatus('Could not reach Solana — please try again. Data: Solana mainnet', 'err');
      return null;
    });
  }

  function loadSnapshot() {
    return fetch('data.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('no snapshot');
      return r.json();
    }).then(function (j) {
      if (!j || !j.address || !Array.isArray(j.tokens) || typeof j.totalValue !== 'number') throw new Error('bad snapshot');
      var age = Date.now() - Date.parse(j.fetchedAt || 0);
      if (age > SNAPSHOT_MAX_AGE_MS) throw new Error('stale snapshot');
      renderPortfolio(j, 'snapshot');
      return j;
    });
  }

  function init() {
    var addrInput = $('addrInput');
    function doLookup() {
      var a = addrInput.value.trim();
      if (!isValidAddress(a)) {
        showNotice(
          'That does not look like a wallet address.',
          'A Solana wallet address is 32 to 44 characters long and uses only letters and numbers (for example, ' + EXAMPLE_ADDRESS.slice(0, 8) + '… ). Check for extra spaces or missing characters, then try again — or tap “Try an example” to see how it works.',
          { example: true }
        );
        setStatus('That address does not look right — check it and try again.', 'err');
        return;
      }
      lookupLive(a);
    }
    $('viewBtn').addEventListener('click', doLookup);
    addrInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') doLookup(); });
    $('exampleBtn').addEventListener('click', function () {
      addrInput.value = EXAMPLE_ADDRESS;
      lookupLive(EXAMPLE_ADDRESS);
    });
    $('noticeRetry').addEventListener('click', function () { doLookup(); });
    $('noticeExample').addEventListener('click', function () {
      addrInput.value = EXAMPLE_ADDRESS;
      lookupLive(EXAMPLE_ADDRESS);
    });

    loadSnapshot().then(function (snap) {
      setStatus('Showing the example wallet from the latest snapshot — refreshing live in the background. Data: CoinGecko API', '');
      lookupLive(snap.address, { background: true }).then(function (live) {
        if (!live) {
          // The snapshot is the real data; the live lookup is best-effort and
          // the public CoinGecko API often rate-limits browsers, so it fails
          // even when the snapshot is minutes old. Only warn when the
          // snapshot itself is getting old — otherwise the yellow "failed"
          // banner makes a healthy page look broken.
          var ageMs = Date.now() - Date.parse(snap.fetchedAt || 0);
          if (ageMs > 30 * 60 * 1000) {
            setStatus('Live refresh failed — still showing the snapshot from ' + fmtClock(Date.parse(snap.fetchedAt)) + '. Data: CoinGecko API', 'warn');
          } else {
            setStatus('Showing the snapshot from ' + fmtClock(Date.parse(snap.fetchedAt)) + ' — live prices update when CoinGecko answers. Data: CoinGecko API', '');
          }
        }
      });
    }).catch(function () {
      // No usable snapshot: fall back to a live lookup of the example wallet,
      // then to the 5-minute browser cache.
      lookupLive(EXAMPLE_ADDRESS).then(function (live) {
        if (live) return;
        try {
          var raw = localStorage.getItem(CACHE_KEY);
          if (raw) {
            var c = JSON.parse(raw);
            if (c && (Date.now() - c.ts) < CACHE_TTL_MS && c.portfolio) {
              renderPortfolio(c.portfolio, 'cache');
              setStatus('Could not load the snapshot or live data — showing a saved copy from a few minutes ago. Data: CoinGecko API', 'warn');
              return;
            }
          }
        } catch (e) { /* ignore */ }
        showNotice(
          'We could not load any wallet data.',
          'The snapshot and the live lookup both failed — CoinGecko or Solana may be busy. Please reload the page to try again.',
          { retry: false, example: false }
        );
        setStatus('Could not load the example wallet or live data — please reload to retry.', 'err');
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
