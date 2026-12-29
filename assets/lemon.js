(function (global) {
  'use strict';

  const FREE_PREVIEW_ROWS = 3;
  const SHUTDOWN_UTC = Date.UTC(2027, 2, 31, 23, 59, 59); // March 31, 2027

  // Major Stripe-supported country codes (ISO-2) — anything outside this list is flagged for Stripe Managed Payments country-coverage verification.
  const CORE_STRIPE_COUNTRIES = new Set([
    'US','GB','CA','AU','NZ','SG','JP','DE','FR','NL','ES','IT','IE','SE','NO','DK','FI','BE','AT','CH','PT','PL','CZ','RO','BG','HR','CY','EE','GR','HU','LV','LT','LU','MT','SK','SI','MX','BR','HK','AE','MY','TH'
  ]);

  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\r') { /* ignore */ }
        else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ''));
    if (nonEmpty.length < 2) return [];
    const headers = nonEmpty[0].map((h) => h.trim().toLowerCase());
    return nonEmpty.slice(1).map((r) => {
      const obj = {};
      headers.forEach((h, i) => { obj[h] = (r[i] || '').trim(); });
      return obj;
    });
  }

  function parseMoney(val) {
    if (typeof val === 'number') return val;
    const cleaned = String(val || '0').replace(/[^0-9.\-]/g, '');
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : 0;
  }

  function normalizeMRR(amount, interval) {
    const iv = String(interval || 'month').toLowerCase();
    if (iv.includes('year') || iv.includes('annual')) return amount / 12;
    if (iv.includes('week')) return amount * 4.33;
    return amount;
  }

  function detectCsvType(filename, rows) {
    const lower = filename.toLowerCase();
    const keys = rows.length ? Object.keys(rows[0]).join(' ') : '';
    if (lower.includes('license') || keys.includes('license_key') || keys.includes('activation_limit')) return 'license_keys';
    if (lower.includes('affiliate') || keys.includes('commission') || keys.includes('share_domain') || keys.includes('unpaid')) return 'affiliates';
    if (lower.includes('sub') || keys.includes('renews_at') || keys.includes('billing_anchor') || keys.includes('card_brand')) return 'subscriptions';
    if (lower.includes('order') || keys.includes('order_number') || keys.includes('subtotal') || keys.includes('total_usd')) return 'orders';
    if (lower.includes('customer') || keys.includes('mrr') || keys.includes('total_revenue')) return 'customers';
    return 'orders';
  }

  function auditDatasets(files) {
    const store = {
      filesCount: files.length,
      orders: [],
      subscriptions: [],
      customers: [],
      licenseKeys: [],
      affiliates: []
    };

    for (const f of files) {
      const rows = parseCSV(f.text);
      const kind = detectCsvType(f.name, rows);
      if (kind === 'orders') store.orders.push(...rows);
      else if (kind === 'subscriptions') store.subscriptions.push(...rows);
      else if (kind === 'customers') store.customers.push(...rows);
      else if (kind === 'license_keys') store.licenseKeys.push(...rows);
      else if (kind === 'affiliates') store.affiliates.push(...rows);
    }

    const activeSubs = store.subscriptions.filter((s) => {
      const st = (s.status || 'active').toLowerCase();
      return !['cancelled', 'canceled', 'expired'].includes(st);
    });

    const paypalSubs = [];
    const geoFlagged = [];
    let paypalMRR = 0;
    let geoMRR = 0;
    let totalActiveMRR = 0;

    activeSubs.forEach((s) => {
      const amt = parseMoney(s.amount || s.price || s.total || s.mrr || 0);
      const interval = s.interval || s.billing_interval || 'month';
      const mrr = normalizeMRR(amt, interval);
      totalActiveMRR += mrr;

      const payMethod = (s.payment_method || s.card_brand || s.payment_processor || '').toLowerCase();
      const country = (s.country || s.country_code || s.billing_country || '').toUpperCase().slice(0, 2);
      const rec = {
        email: s.user_email || s.customer_email || s.email || 'unknown',
        name: s.user_name || s.customer_name || s.name || '',
        product: s.product_name || s.variant_name || s.plan || 'Subscription',
        interval,
        amount: amt,
        mrr,
        country: country || '??'
      };

      if (payMethod.includes('paypal')) {
        paypalSubs.push(rec);
        paypalMRR += mrr;
      }
      if (country && !CORE_STRIPE_COUNTRIES.has(country)) {
        geoFlagged.push(rec);
        geoMRR += mrr;
      }
    });

    const orderRevenue = store.orders.reduce((sum, o) => sum + parseMoney(o.total_usd || o.total || o.amount || o.subtotal || 0), 0);
    const unpaidAffiliates = store.affiliates.reduce((sum, a) => sum + parseMoney(a.unpaid_commission || a.unpaid || a.pending_payout || 0), 0);

    return {
      ...store,
      activeSubsCount: activeSubs.length,
      totalActiveMRR,
      paypalSubs,
      paypalMRR,
      geoFlagged,
      geoMRR,
      orderRevenue,
      unpaidAffiliates
    };
  }

  function calculateFees(params) {
    const rev = Math.max(0, Number(params.rev) || 0);
    const tx = Math.max(1, Number(params.tx) || 1);
    const lsExtra = Math.max(0, Number(params.lsExtra) || 0);
    const stripePct = Math.max(0, Number(params.stripePct) || 0);
    const stripeFix = Math.max(0, Number(params.stripeFix) || 0);

    const lsMonthly = rev * ((5 + lsExtra) / 100) + tx * 0.50;
    const rows = [
      {
        name: 'Lemon Squeezy (Baseline — Ends Mar 31, 2027)',
        formula: (5 + lsExtra).toFixed(1) + '% + $0.50',
        monthly: lsMonthly
      },
      {
        name: 'Stripe Managed Payments (LS Migrator Promo until Dec 1, 2027)',
        formula: '1.5% MoR + ' + stripePct.toFixed(1) + '% + $' + stripeFix.toFixed(2),
        monthly: rev * ((1.5 + stripePct) / 100) + tx * stripeFix
      },
      {
        name: 'Stripe Managed Payments (Standard Post-Dec 1, 2027)',
        formula: '3.5% MoR + ' + stripePct.toFixed(1) + '% + $' + stripeFix.toFixed(2),
        monthly: rev * ((3.5 + stripePct) / 100) + tx * stripeFix
      },
      {
        name: params.alt1Name || 'Custom Alternative A',
        formula: Number(params.alt1Pct).toFixed(1) + '% + $' + Number(params.alt1Fix).toFixed(2),
        monthly: rev * (Number(params.alt1Pct) / 100) + tx * Number(params.alt1Fix)
      },
      {
        name: params.alt2Name || 'Custom Alternative B',
        formula: Number(params.alt2Pct).toFixed(1) + '% + $' + Number(params.alt2Fix).toFixed(2),
        monthly: rev * (Number(params.alt2Pct) / 100) + tx * Number(params.alt2Fix)
      }
    ];

    return rows.map((r) => ({
      ...r,
      effectivePct: rev > 0 ? (r.monthly / rev) * 100 : 0,
      annual: r.monthly * 12,
      annualDeltaVsLS: (r.monthly - lsMonthly) * 12
    }));
  }

  function csvEsc(v) {
    const s = String(v === undefined || v === null ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildLicenseKeysCSV(keys, isPro) {
    const slice = isPro ? keys : keys.slice(0, FREE_PREVIEW_ROWS);
    const lines = ['license_key,status,customer_email,product,activation_limit,instances_count,expires_at'];
    slice.forEach((k) => {
      lines.push([
        k.key || k.license_key || '',
        k.status || 'active',
        k.user_email || k.customer_email || k.email || '',
        k.product_name || k.product || '',
        k.activation_limit || '',
        k.instances_count || k.activations || '0',
        k.expires_at || ''
      ].map(csvEsc).join(','));
    });
    return lines.join('\n') + '\n';
  }

  function buildAffiliatesCSV(affs, isPro) {
    const slice = isPro ? affs : affs.slice(0, FREE_PREVIEW_ROWS);
    const lines = ['affiliate_name,email,code,referrals,paid_commission,unpaid_commission'];
    slice.forEach((a) => {
      lines.push([
        a.name || a.user_name || '',
        a.email || a.user_email || '',
        a.code || a.share_domain || '',
        a.referrals || a.total_referrals || '0',
        a.paid_commission || a.paid || '0',
        a.unpaid_commission || a.unpaid || a.pending_payout || '0'
      ].map(csvEsc).join(','));
    });
    return lines.join('\n') + '\n';
  }

  function buildPayPalOutreachCSV(ppSubs, isPro) {
    const slice = isPro ? ppSubs : ppSubs.slice(0, FREE_PREVIEW_ROWS);
    const lines = ['email,name,product,interval,amount,mrr,country'];
    slice.forEach((s) => {
      lines.push([s.email, s.name, s.product, s.interval, s.amount.toFixed(2), s.mrr.toFixed(2), s.country].map(csvEsc).join(','));
    });
    return lines.join('\n') + '\n';
  }

  function buildPayPalEmailMarkdown(ppSubs) {
    return [
      '# PayPal Subscriber Re-Subscribe Email Sequence (Lemon Squeezy Migration)',
      '',
      'Affected PayPal subscribers detected: **' + ppSubs.length + '**',
      '',
      '## Email 1 — 30 Days Before Cutoff (Subject: Action needed to keep your {{product}} subscription active)',
      '',
      'Hi {{name}},',
      '',
      'Our billing provider (Lemon Squeezy) is shutting down on March 31, 2027, and PayPal subscriptions cannot be transferred automatically to our new billing portal.',
      '',
      'To keep your **{{product}}** access uninterrupted (and keep your current rate of **${{amount}}/{{interval}}**), please re-activate your subscription here:',
      '',
      '👉 **[INSERT YOUR NEW CHECKOUT / PORTAL LINK]**',
      '',
      'Once you activate, we will immediately cancel your old PayPal renewal so you are never double-billed.',
      '',
      'Thanks for sticking with us!',
      '',
      '## Email 2 — 7 Days Before Cutoff (Subject: Final reminder — your PayPal renewal stops March 31)',
      '',
      'Hi {{name}},',
      '',
      'Quick reminder that Lemon Squeezy stops processing PayPal renewals on March 31, 2027. Re-subscribe in 30 seconds here to avoid any interruption: **[INSERT LINK]**.'
    ].join('\n') + '\n';
  }

  function buildRiskReportMd(audit) {
    return [
      '# LemonExit — Offline Migration Risk Report',
      '',
      '- Active subscriptions audited: ' + audit.activeSubsCount + ' ($' + audit.totalActiveMRR.toFixed(2) + '/mo MRR)',
      '- **PayPal subscriptions at risk (cannot auto-migrate)**: ' + audit.paypalSubs.length + ' ($' + audit.paypalMRR.toFixed(2) + '/mo MRR)',
      '- **Subscriptions in regions needing Stripe Managed Payments coverage check**: ' + audit.geoFlagged.length + ' ($' + audit.geoMRR.toFixed(2) + '/mo MRR)',
      '- **License keys (not auto-migrated)**: ' + audit.licenseKeys.length,
      '- **Affiliate partners (not auto-migrated)**: ' + audit.affiliates.length + ' ($' + audit.unpaidAffiliates.toFixed(2) + ' unpaid)',
      '',
      'Recommended start date per Lemon Squeezy docs: **Mid-January 2027** (hard cutoff: **March 31, 2027**).'
    ].join('\n') + '\n';
  }

  function generateSampleCSVs() {
    const subs = [
      'id,user_email,user_name,product_name,status,payment_method,amount,interval,country',
      'sub_1,alex@acme.io,Alex Chen,Pro SaaS Monthly,active,paypal,29.00,month,US',
      'sub_2,maria@studio.es,Maria Lopez,Pro SaaS Monthly,active,card,29.00,month,ES',
      'sub_3,raj@devworks.in,Raj Patel,Team Annual,active,paypal,240.00,year,IN',
      'sub_4,kenji@kobe.jp,Kenji Sato,Pro SaaS Monthly,active,card,29.00,month,JP',
      'sub_5,lucas@sp.br,Lucas Silva,Pro SaaS Monthly,active,paypal,29.00,month,BR',
      'sub_6,amina@lagos.ng,Amina Bello,Pro SaaS Monthly,active,card,29.00,month,NG',
      'sub_7,sarah@london.co.uk,Sarah Mills,Team Annual,active,paypal,240.00,year,GB',
      'sub_8,ivan@kyiv.ua,Ivan Koval,Pro SaaS Monthly,active,card,29.00,month,UA'
    ].join('\n');

    const orders = [
      'order_number,total_usd,status',
      '1001,29.00,paid',
      '1002,240.00,paid',
      '1003,49.00,paid',
      '1004,29.00,paid',
      '1005,240.00,paid'
    ].join('\n');

    const keys = [
      'license_key,status,user_email,product_name,activation_limit,instances_count,expires_at',
      'LSKEY-9A8B-7C6D-5E4F-1001,active,alex@acme.io,Desktop Pro,3,2,',
      'LSKEY-9A8B-7C6D-5E4F-1002,active,maria@studio.es,Desktop Pro,3,1,',
      'LSKEY-9A8B-7C6D-5E4F-1003,active,raj@devworks.in,Team Pack,10,6,',
      'LSKEY-9A8B-7C6D-5E4F-1004,active,kenji@kobe.jp,Desktop Pro,3,1,',
      'LSKEY-9A8B-7C6D-5E4F-1005,inactive,sarah@london.co.uk,Desktop Pro,3,0,'
    ].join('\n');

    const affiliates = [
      'name,email,code,referrals,paid_commission,unpaid_commission',
      'DevNewsletter,partners@devnews.io,devnews,42,610.00,145.50',
      'IndieMakerYT,creator@indie.tv,indieyt,19,220.00,88.00',
      'SaaSWeekly,ads@saasweekly.com,saaswk,11,110.00,42.25',
      'CodeBlog,hello@codeblog.dev,codeblog,7,55.00,19.00'
    ].join('\n');

    return [
      { name: 'subscriptions.csv', text: subs },
      { name: 'orders.csv', text: orders },
      { name: 'license-keys.csv', text: keys },
      { name: 'affiliates.csv', text: affiliates }
    ];
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      auditDatasets,
      calculateFees,
      buildLicenseKeysCSV,
      buildAffiliatesCSV,
      buildPayPalOutreachCSV,
      generateSampleCSVs
    };
    return;
  }

  // --- Browser UI ---
  const state = { audit: null, isPro: (typeof window !== "undefined" && !!window.LEMON_EXIT_CONFIG && window.LEMON_EXIT_CONFIG.offlinePro === true), activeTab: 'risks' };
  const $ = (id) => document.getElementById(id);

  function updateCountdown() {
    const diff = SHUTDOWN_UTC - Date.now();
    const el = $('countdown-pill');
    if (!el) return;
    if (diff <= 0) { el.textContent = 'Lemon Squeezy Shutdown Passed (Mar 31, 2027)'; return; }
    const days = Math.floor(diff / 86400000);
    el.textContent = 'LS Shutdown (Mar 31, 2027): ' + days + ' days left';
  }

  function applyAffiliates() {
    const aff = global.AFFILIATES || {};
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function downloadBlob(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderCalculator() {
    const rows = calculateFees({
      rev: $('calc-rev').value,
      tx: $('calc-tx').value,
      lsExtra: $('calc-ls-extra').value,
      stripePct: $('calc-stripe-pct').value,
      stripeFix: $('calc-stripe-fix').value,
      alt1Name: $('alt1-name').value,
      alt1Pct: $('alt1-pct').value,
      alt1Fix: $('alt1-fix').value,
      alt2Name: $('alt2-name').value,
      alt2Pct: $('alt2-pct').value,
      alt2Fix: $('alt2-fix').value
    });

    const tbody = $('calc-tbody');
    tbody.innerHTML = '';
    rows.forEach((r, idx) => {
      const tr = document.createElement('tr');
      let deltaHtml = '<span class="muted">Baseline</span>';
      if (idx > 0) {
        const sign = r.annualDeltaVsLS < 0 ? 'Save $' : '+$';
        const cls = r.annualDeltaVsLS <= 0 ? 'delta-save' : 'delta-more';
        deltaHtml = '<span class="' + cls + '">' + sign + Math.abs(r.annualDeltaVsLS).toFixed(0) + '/yr</span>';
      }
      tr.innerHTML =
        '<td><strong>' + esc(r.name) + '</strong></td>' +
        '<td><code>' + esc(r.formula) + '</code></td>' +
        '<td>$' + r.monthly.toFixed(2) + '</td>' +
        '<td>' + r.effectivePct.toFixed(2) + '%</td>' +
        '<td>$' + r.annual.toFixed(0) + '</td>' +
        '<td>' + deltaHtml + '</td>';
      tbody.appendChild(tr);
    });
  }

  function renderAudit() {
    const a = state.audit;
    if (!a) return;
    $('workspace').classList.remove('hidden');
    $('btn-clear').classList.remove('hidden');

    $('kpi-paypal-subs').textContent = String(a.paypalSubs.length);
    $('kpi-paypal-mrr').textContent = '$' + a.paypalMRR.toFixed(2) + '/mo MRR';
    $('kpi-paypal-card').className = 'kpi-card ' + (a.paypalSubs.length > 0 ? 'is-danger' : '');

    $('kpi-geo-count').textContent = String(a.geoFlagged.length);
    $('kpi-geo-rev').textContent = '$' + a.geoMRR.toFixed(2) + '/mo exposure';
    $('kpi-geo-card').className = 'kpi-card ' + (a.geoFlagged.length > 0 ? 'is-warn' : '');

    $('kpi-keys').textContent = String(a.licenseKeys.length);
    $('kpi-affiliates').textContent = String(a.affiliates.length);
    $('kpi-aff-unpaid').textContent = '$' + a.unpaidAffiliates.toFixed(2) + ' unpaid';
    $('kpi-totals').textContent = a.activeSubsCount + ' / ' + a.orders.length;
    $('kpi-files-note').textContent = a.filesCount + ' CSV(s) parsed';

    $('exports-tier-note').textContent = state.isPro
      ? 'Pro unlocked: exporting 100% of records.'
      : 'Free mode previews the first ' + FREE_PREVIEW_ROWS + ' rows of each export. Unlock Pro ($24) for complete files.';

    // Auto-populate calculator if we have real MRR
    if (a.totalActiveMRR > 0) {
      $('calc-rev').value = String(Math.round(a.totalActiveMRR));
      $('calc-tx').value = String(Math.max(1, a.activeSubsCount));
      renderCalculator();
    }

    const cards = $('risk-cards');
    cards.innerHTML = '';
    const items = [
      {
        cls: a.paypalSubs.length ? 'high' : 'ok',
        title: 'PayPal Subscriptions (' + a.paypalSubs.length + ')',
        desc: a.paypalSubs.length
          ? '$' + a.paypalMRR.toFixed(2) + '/mo ($' + (a.paypalMRR * 12).toFixed(0) + '/yr) will NOT auto-migrate. Send re-subscribe links before March 31.'
          : 'No active PayPal subscriptions detected.'
      },
      {
        cls: a.geoFlagged.length ? 'warn' : 'ok',
        title: 'Country Coverage Review (' + a.geoFlagged.length + ')',
        desc: a.geoFlagged.length
          ? 'Found active subscribers in countries outside core Stripe markets ($' + a.geoMRR.toFixed(2) + '/mo). Verify Stripe Managed Payments availability.'
          : 'All detected subscriber countries are in core Stripe markets.'
      },
      {
        cls: a.licenseKeys.length ? 'warn' : 'ok',
        title: 'License Keys (' + a.licenseKeys.length + ')',
        desc: 'Official migration does not move license keys. Export exact strings before shutdown.'
      },
      {
        cls: a.affiliates.length ? 'warn' : 'ok',
        title: 'Affiliates (' + a.affiliates.length + ' partners)',
        desc: 'Unpaid balance detected: $' + a.unpaidAffiliates.toFixed(2) + '. Reconcile and settle before March 31.'
      }
    ];
    items.forEach((it) => {
      const div = document.createElement('div');
      div.className = 'risk-item ' + it.cls;
      div.innerHTML = '<strong>' + esc(it.title) + '</strong><span>' + esc(it.desc) + '</span>';
      cards.appendChild(div);
    });

    const ptb = $('paypal-tbody');
    ptb.innerHTML = '';
    if (!a.paypalSubs.length) {
      ptb.innerHTML = '<tr><td colspan="5" class="muted">No active PayPal subscriptions found.</td></tr>';
    } else {
      a.paypalSubs.forEach((s) => {
        const tr = document.createElement('tr');
        tr.innerHTML =
          '<td>' + esc(s.email) + '</td>' +
          '<td>' + esc(s.product) + '</td>' +
          '<td>' + esc(s.interval) + '</td>' +
          '<td>$' + s.amount.toFixed(2) + '</td>' +
          '<td><code>' + esc(s.country) + '</code></td>';
        ptb.appendChild(tr);
      });
    }
  }

  async function handleFiles(fileList) {
    if (!fileList || !fileList.length) return;
    const files = [];
    for (const f of Array.from(fileList)) {
      files.push({ name: f.name, text: await f.text() });
    }
    state.audit = auditDatasets(files);
    $('status-line').textContent = 'Audited ' + files.length + ' CSV file(s) offline — 0 bytes sent.';
    renderAudit();
  }

  function bindEvents() {
    const dz = $('dropzone');
    const fi = $('file-input');

    $('btn-browse').addEventListener('click', (e) => { e.stopPropagation(); fi.click(); });
    $('btn-sample').addEventListener('click', (e) => {
      e.stopPropagation();
      state.audit = auditDatasets(generateSampleCSVs());
      $('status-line').textContent = 'Loaded synthetic sample store export (4 CSVs: Subscriptions, Orders, License Keys, Affiliates).';
      renderAudit();
    });
    $('btn-clear').addEventListener('click', (e) => {
      e.stopPropagation();
      state.audit = null;
      $('workspace').classList.add('hidden');
      $('btn-clear').classList.add('hidden');
      $('status-line').textContent = 'Cleared from memory.';
    });

    dz.addEventListener('click', () => fi.click());
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('dragover'); handleFiles(e.dataTransfer.files); });
    fi.addEventListener('change', () => { handleFiles(fi.files); fi.value = ''; });

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab').forEach((b) => { b.classList.toggle('active', b === btn); b.setAttribute('aria-selected', String(b === btn)); });
        document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
        $('panel-' + state.activeTab).classList.add('active');
      });
    });

    ['calc-rev','calc-tx','calc-ls-extra','calc-stripe-pct','calc-stripe-fix','alt1-name','alt1-pct','alt1-fix','alt2-name','alt2-pct','alt2-fix'].forEach((id) => {
      $(id).addEventListener('input', renderCalculator);
    });

    $('btn-dl-risk-md').addEventListener('click', () => { if (state.audit) downloadBlob('lemonexit-risk-report.md', buildRiskReportMd(state.audit), 'text/markdown'); });
    $('btn-dl-keys-csv').addEventListener('click', () => { if (state.audit) downloadBlob('lemonexit-license-keys.csv', buildLicenseKeysCSV(state.audit.licenseKeys, state.isPro), 'text/csv;charset=utf-8'); });
    $('btn-dl-keys-json').addEventListener('click', () => {
      if (!state.audit) return;
      const slice = state.isPro ? state.audit.licenseKeys : state.audit.licenseKeys.slice(0, FREE_PREVIEW_ROWS);
      downloadBlob('lemonexit-license-keys.json', JSON.stringify(slice, null, 2) + '\n', 'application/json');
    });
    $('btn-dl-aff-csv').addEventListener('click', () => { if (state.audit) downloadBlob('lemonexit-affiliates-reconciliation.csv', buildAffiliatesCSV(state.audit.affiliates, state.isPro), 'text/csv;charset=utf-8'); });
    $('btn-dl-pp-csv').addEventListener('click', () => { if (state.audit) downloadBlob('lemonexit-paypal-subscribers.csv', buildPayPalOutreachCSV(state.audit.paypalSubs, state.isPro), 'text/csv;charset=utf-8'); });
    $('btn-dl-pp-md').addEventListener('click', () => { if (state.audit) downloadBlob('lemonexit-paypal-outreach-templates.md', buildPayPalEmailMarkdown(state.audit.paypalSubs), 'text/markdown'); });

  }

  applyAffiliates();
  bindEvents();
  updateCountdown();
  renderCalculator();
})(typeof window !== 'undefined' ? window : globalThis);

;(function () {
  function renderProPurchase() {
    var cfg = window.LEMON_EXIT_CONFIG || {};
    var box = document.getElementById("pro-purchase");
    if (!box) return;
    var price = cfg.proPriceLabel || ("$" + (cfg.proPriceUsd || cfg.priceUsd));
    if (!/one[ -]?time/i.test(price)) price += " one-time";
    document.getElementById("pro-purchase-price").textContent = price;
    var target = document.getElementById("pro-checkout");
    target.textContent = "";
    var url = typeof cfg.checkoutUrl === "string" ? cfg.checkoutUrl.trim() : "";
    if (url && /^https:\/\//i.test(url)) {
      var link = document.createElement("a");
      link.id = "pro-get-link";
      link.className = "btn";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Get Pro";
      target.appendChild(link);
    } else {
      target.textContent = "Coming soon on SellApp";
    }
    if (cfg.offlinePro === true) {
      target.textContent = "You are using the Pro offline package.";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderProPurchase);
  else renderProPurchase();
})();
