(function () {
  "use strict";

  let CONFIG = {
    productName: "LemonExit Pro",
    priceUsd: 24,
    checkoutUrl: "https://soldevtools.sell.app"
  };
  let isPro = localStorage.getItem("lemonexit_pro_unlocked") === "1";

  // Standard ISO-2 countries commonly needing Stripe Managed Payments coverage verification
  const VERIFY_STRIPE_COUNTRIES = new Set([
    "AR", "BD", "CO", "EG", "ID", "IN", "KE", "NG", "PH", "PK", "TR", "TW", "UA", "VN", "ZA"
  ]);

  let store = {
    orders: [],
    subscriptions: [],
    customers: [],
    licenses: [],
    affiliates: [],
    filesLoaded: []
  };

  fetch("./config.json").then(r => (r.ok ? r.json() : null)).then(d => {
    if (d) CONFIG = Object.assign(CONFIG, d);
    applyConfig();
  }).catch(() => applyConfig());

  function applyConfig() {
    document.querySelectorAll("[data-pro-link]").forEach(el => { el.href = CONFIG.checkoutUrl; });
    document.querySelectorAll("[data-pro-price]").forEach(el => { el.textContent = "$" + CONFIG.priceUsd; });
    const badge = document.getElementById("proStatusBadge");
    if (badge) {
      badge.textContent = isPro ? "PRO UNLOCKED" : "FREE RISK AUDIT";
      badge.className = isPro ? "badge badge-pro" : "badge badge-free";
    }
  }

  // Countdowns: Recommended Start (2027-01-15 UTC) & Hard Shutdown (2027-03-31 23:59:59 UTC)
  const REC_START = Date.UTC(2027, 0, 15, 0, 0, 0);
  const HARD_END = Date.UTC(2027, 2, 31, 23, 59, 59);
  function fmtCd(ts) {
    const diff = Math.max(0, ts - Date.now());
    if (diff === 0) return "REACHED";
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    return `${d}d ${String(h).padStart(2, "0")}h`;
  }
  function updateCountdowns() {
    const r = document.getElementById("cdStart");
    const e = document.getElementById("cdEnd");
    if (r) r.textContent = fmtCd(REC_START);
    if (e) e.textContent = fmtCd(HARD_END);
  }
  setInterval(updateCountdowns, 30000);
  updateCountdowns();

  // RFC-4180 aware CSV parser
  function parseCsv(text) {
    const rows = [];
    let cur = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { cur.push(field); field = ""; }
        else if (ch === "\n") { cur.push(field.replace(/\r$/, "")); rows.push(cur); cur = []; field = ""; }
        else field += ch;
      }
    }
    if (field.length > 0 || cur.length > 0) { cur.push(field.replace(/\r$/, "")); rows.push(cur); }
    const nonEmpty = rows.filter(r => r.some(c => c.trim() !== ""));
    if (nonEmpty.length < 2) return { headers: [], records: [] };
    const headers = nonEmpty[0].map(h => h.trim().toLowerCase().replace(/\s+/g, "_"));
    const records = nonEmpty.slice(1).map(r => {
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = (r[idx] || "").trim(); });
      return obj;
    });
    return { headers, records };
  }

  function classifyCsv(filename, headers) {
    const f = filename.toLowerCase();
    const h = headers.join(" ");
    if (f.includes("license") || h.includes("license_key") || (h.includes("key") && h.includes("activation"))) return "licenses";
    if (f.includes("affiliate") || h.includes("share_domain") || h.includes("total_earnings") || h.includes("unpaid")) return "affiliates";
    if (f.includes("subscription") || h.includes("billing_anchor") || h.includes("renews_at") || h.includes("card_brand")) return "subscriptions";
    if (f.includes("order") || h.includes("order_number") || h.includes("subtotal") || h.includes("total_usd")) return "orders";
    if (f.includes("customer") || h.includes("mrr") || h.includes("country")) return "customers";
    return "orders";
  }

  function numVal(obj, ...keys) {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== "") {
        const cleaned = String(obj[k]).replace(/[^0-9.\-]/g, "");
        const v = parseFloat(cleaned);
        if (!Number.isNaN(v)) return v;
      }
    }
    return 0;
  }

  function strVal(obj, ...keys) {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== "") return String(obj[k]).trim();
    }
    return "";
  }

  function fmtUsd(v) {
    return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  function csvCell(v) {
    const s = String(v == null ? "" : v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function runAudit() {
    const subs = store.subscriptions;
    const orders = store.orders;
    const licenses = store.licenses;
    const affiliates = store.affiliates;

    let activeSubs = 0;
    let totalMrr = 0;
    let paypalSubs = [];
    let paypalMrr = 0;
    let countryRiskSubs = [];
    let countryRiskMrr = 0;

    subs.forEach(s => {
      const status = strVal(s, "status", "state").toLowerCase();
      if (status && !["active", "on_trial", "past_due", "paused"].includes(status)) return;
      activeSubs++;
      const amount = numVal(s, "mrr", "price", "amount", "total", "subtotal");
      totalMrr += amount;

      const method = (strVal(s, "payment_method", "card_brand", "gateway", "provider") + " " + strVal(s, "billing_method")).toLowerCase();
      const country = strVal(s, "country", "country_code", "billing_country").toUpperCase();
      const email = strVal(s, "user_email", "customer_email", "email");
      const name = strVal(s, "user_name", "customer_name", "name");
      const plan = strVal(s, "variant_name", "product_name", "plan");

      if (method.includes("paypal")) {
        paypalSubs.push({ email, name, plan, amount, country, status: status || "active" });
        paypalMrr += amount;
      }
      if (country && VERIFY_STRIPE_COUNTRIES.has(country)) {
        countryRiskSubs.push({ email, name, plan, amount, country, method: method || "card" });
        countryRiskMrr += amount;
      }
    });

    // Also inspect orders for avg order value & monthly volume to prefill fee calculator
    let orderSum = 0;
    orders.forEach(o => { orderSum += numVal(o, "total", "total_usd", "subtotal", "amount"); });
    if (orders.length > 0 && orderSum > 0) {
      const avgOrder = orderSum / orders.length;
      document.getElementById("feeTxCount").value = String(Math.max(10, orders.length * 4));
      document.getElementById("feeAvgOrder").value = avgOrder.toFixed(2);
      runFeeComparison();
    } else if (totalMrr > 0 && activeSubs > 0) {
      document.getElementById("feeTxCount").value = String(activeSubs);
      document.getElementById("feeAvgOrder").value = (totalMrr / activeSubs).toFixed(2);
      runFeeComparison();
    }

    const totalUnpaidAff = affiliates.reduce((sum, a) => sum + numVal(a, "unpaid_earnings", "unpaid", "pending_payout", "balance"), 0);

    document.getElementById("auditPanel").style.display = "block";
    document.getElementById("filesSummary").textContent =
      `Loaded locally (0 bytes uploaded): ${store.filesLoaded.join(", ")} · Orders: ${orders.length}, Subscriptions: ${subs.length}, Licenses: ${licenses.length}, Affiliates: ${affiliates.length}.`;

    document.getElementById("statPaypalMrr").textContent = `${fmtUsd(paypalMrr)}/mo`;
    document.getElementById("statPaypalSub").textContent = `${paypalSubs.length} PayPal subs (won't auto-migrate)`;

    document.getElementById("statCountryMrr").textContent = `${fmtUsd(countryRiskMrr)}/mo`;
    document.getElementById("statCountrySub").textContent = `${countryRiskSubs.length} subs in verify-coverage countries`;

    document.getElementById("statLicenses").textContent = String(licenses.length);
    document.getElementById("statAffiliates").textContent = `${affiliates.length} (${fmtUsd(totalUnpaidAff)} unpaid)`;

    // Render Risk Table
    const tbody = document.getElementById("riskTableBody");
    const riskRows = [
      ...paypalSubs.map(r => ({ type: "PayPal Subscription", email: r.email, detail: `${r.plan} (${r.country || "—"})`, mrr: r.amount, action: "Send re-subscribe link before Mar 31" })),
      ...countryRiskSubs.map(r => ({ type: `Country Coverage (${r.country})`, email: r.email, detail: `${r.plan} · ${r.method}`, mrr: r.amount, action: "Verify Stripe Managed Payments support or route to alt MoR" }))
    ];
    tbody.innerHTML = riskRows.length
      ? riskRows.map(r => `
          <tr>
            <td><span class="pill ${r.type.startsWith("PayPal") ? "pill-danger" : "pill-warn"}">${escapeHtml(r.type)}</span></td>
            <td><code>${escapeHtml(r.email || "—")}</code></td>
            <td>${escapeHtml(r.detail)}</td>
            <td style="font-weight:700;">${fmtUsd(r.mrr)}</td>
            <td>${escapeHtml(r.action)}</td>
          </tr>
        `).join("")
      : `<tr><td colspan="5" style="color:var(--good);">No PayPal subscriptions or flagged country rows detected in the uploaded CSVs.</td></tr>`;

    store._lastPaypalSubs = paypalSubs;
  }

  // Fee Comparison Calculator (Lemon Squeezy vs Stripe Managed Payments Promo/Std vs 2 Fully Customizable Alternatives)
  function runFeeComparison() {
    const tx = Math.max(1, parseFloat(document.getElementById("feeTxCount").value) || 200);
    const aov = Math.max(1, parseFloat(document.getElementById("feeAvgOrder").value) || 29);
    const gross = tx * aov;

    const stripeProcPct = Math.max(0, parseFloat(document.getElementById("stripeProcPct").value) || 2.9);
    const stripeProcFix = Math.max(0, parseFloat(document.getElementById("stripeProcFix").value) || 0.30);

    const alt1Name = (document.getElementById("alt1Name").value || "Custom Alt A").trim();
    const alt1Pct = Math.max(0, parseFloat(document.getElementById("alt1Pct").value) || 0);
    const alt1Fix = Math.max(0, parseFloat(document.getElementById("alt1Fix").value) || 0);

    const alt2Name = (document.getElementById("alt2Name").value || "Custom Alt B").trim();
    const alt2Pct = Math.max(0, parseFloat(document.getElementById("alt2Pct").value) || 0);
    const alt2Fix = Math.max(0, parseFloat(document.getElementById("alt2Fix").value) || 0);

    const calc = (pct, fix) => gross * (pct / 100) + tx * fix;
    const rows = [
      { name: "Lemon Squeezy (Retiring Mar 31, 2027)", formula: "5.0% + $0.50 (+ surcharges)", fee: calc(5.0, 0.50) },
      { name: "Stripe Managed Payments (Migrated Promo thru Dec 1, 2027)", formula: `1.5% + ${stripeProcPct}% + $${stripeProcFix.toFixed(2)}`, fee: calc(1.5 + stripeProcPct, stripeProcFix) },
      { name: "Stripe Managed Payments (Standard after Dec 1, 2027)", formula: `3.5% + ${stripeProcPct}% + $${stripeProcFix.toFixed(2)}`, fee: calc(3.5 + stripeProcPct, stripeProcFix) },
      { name: alt1Name + " (Custom)", formula: `${alt1Pct}% + $${alt1Fix.toFixed(2)}`, fee: calc(alt1Pct, alt1Fix) },
      { name: alt2Name + " (Custom)", formula: `${alt2Pct}% + $${alt2Fix.toFixed(2)}`, fee: calc(alt2Pct, alt2Fix) }
    ];

    const lsFee = rows[0].fee;
    const tbody = document.getElementById("feeTableBody");
    tbody.innerHTML = rows.map((r, i) => {
      const effPct = (r.fee / gross) * 100;
      const diff = r.fee - lsFee;
      const diffLabel = i === 0 ? "Baseline" : (diff <= 0 ? `<span style="color:var(--good);">Save ${fmtUsd(Math.abs(diff))}/mo</span>` : `<span style="color:var(--danger);">+${fmtUsd(diff)}/mo</span>`);
      return `
        <tr>
          <td><strong>${escapeHtml(r.name)}</strong></td>
          <td><code>${escapeHtml(r.formula)}</code></td>
          <td style="font-family:ui-monospace,monospace;font-weight:700;">${fmtUsd(r.fee)}</td>
          <td>${effPct.toFixed(2)}%</td>
          <td>${diffLabel}</td>
        </tr>
      `;
    }).join("");
    document.getElementById("grossVolLabel").textContent = `${fmtUsd(gross)}/mo (${tx} orders × ${fmtUsd(aov)})`;
  }

  ["feeTxCount", "feeAvgOrder", "stripeProcPct", "stripeProcFix", "alt1Name", "alt1Pct", "alt1Fix", "alt2Name", "alt2Pct", "alt2Fix"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", runFeeComparison);
  });

  // Pro Exports
  function downloadText(filename, content, mime) {
    const blob = new Blob([content], { type: mime || "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
  }

  function requirePro() {
    if (isPro) return true;
    alert("Unlock LemonExit Pro ($" + CONFIG.priceUsd + " one-time) to export cleaned License Keys CSV, Affiliate Reconciliation CSV, and PayPal Re-Subscription outreach templates.");
    return false;
  }

  document.getElementById("exportLicensesBtn").addEventListener("click", () => {
    if (!requirePro()) return;
    if (store.licenses.length === 0) { alert("No License Keys CSV loaded yet."); return; }
    const lines = ["license_key,status,customer_email,product,activation_limit,instances_count,expires_at"];
    store.licenses.forEach(l => {
      lines.push([
        strVal(l, "key", "license_key"),
        strVal(l, "status") || "active",
        strVal(l, "user_email", "customer_email", "email"),
        strVal(l, "product_name", "variant_name", "product"),
        strVal(l, "activation_limit") || "1",
        strVal(l, "instances_count") || "0",
        strVal(l, "expires_at")
      ].map(csvCell).join(","));
    });
    downloadText("lemonexit-cleaned-license-keys.csv", lines.join("\n"), "text/csv;charset=utf-8");
  });

  document.getElementById("exportAffiliatesBtn").addEventListener("click", () => {
    if (!requirePro()) return;
    if (store.affiliates.length === 0) { alert("No Affiliates CSV loaded yet."); return; }
    const lines = ["affiliate_name,email,status,total_earnings_usd,unpaid_balance_usd,payout_action"];
    store.affiliates.forEach(a => {
      const unpaid = numVal(a, "unpaid_earnings", "unpaid", "pending_payout", "balance");
      lines.push([
        strVal(a, "user_name", "name"),
        strVal(a, "user_email", "email"),
        strVal(a, "status") || "active",
        numVal(a, "total_earnings", "earnings").toFixed(2),
        unpaid.toFixed(2),
        unpaid > 0 ? "PAY_BEFORE_MAR_31" : "MIGRATE_LINK"
      ].map(csvCell).join(","));
    });
    downloadText("lemonexit-affiliate-reconciliation.csv", lines.join("\n"), "text/csv;charset=utf-8");
  });

  document.getElementById("exportPaypalEmailBtn").addEventListener("click", () => {
    if (!requirePro()) return;
    const pp = store._lastPaypalSubs || [];
    const lines = [
      "# PayPal Subscriber Re-Subscription Outreach Kit (Before March 31, 2027)",
      "",
      "## Email Subject",
      "Action required before March 31: Keep your {{PRODUCT_NAME}} subscription active",
      "",
      "## Email Body",
      "Hi {{CUSTOMER_NAME}},",
      "",
      "Our billing provider (Lemon Squeezy) is shutting down on March 31, 2027. Because PayPal subscriptions cannot be automatically transferred to our new checkout, your current {{PLAN_NAME}} plan will stop renewing after March 31.",
      "",
      "To avoid any interruption (and keep your current rate), please re-activate your subscription here in 30 seconds:",
      "{{NEW_CHECKOUT_URL}}",
      "",
      "Once you confirm, we'll cancel the old Lemon Squeezy billing profile immediately so you're never double-charged.",
      "",
      "---",
      `## Flagged PayPal Subscribers (${pp.length} found)`,
      "email,name,plan,mrr_usd"
    ];
    pp.forEach(r => lines.push([r.email, r.name, r.plan, r.amount.toFixed(2)].map(csvCell).join(",")));
    downloadText("lemonexit-paypal-resubscribe-kit.md", lines.join("\n"), "text/markdown;charset=utf-8");
  });

  // Sample realistic Lemon Squeezy export
  function loadSampleStore() {
    store = { orders: [], subscriptions: [], customers: [], licenses: [], affiliates: [], filesLoaded: ["sample-subscriptions.csv", "sample-orders.csv", "sample-licenses.csv", "sample-affiliates.csv"] };
    store.subscriptions = [
      { user_email: "alex@acme.io", user_name: "Alex Rivera", variant_name: "Pro Monthly", status: "active", mrr: "29", payment_method: "paypal", country: "US" },
      { user_email: "priya@devstudio.in", user_name: "Priya Nair", variant_name: "Team Monthly", status: "active", mrr: "79", payment_method: "card", country: "IN" },
      { user_email: "lukas@berlin.de", user_name: "Lukas Weber", variant_name: "Pro Monthly", status: "active", mrr: "29", payment_method: "paypal", country: "DE" },
      { user_email: "mei@taipei.tw", user_name: "Mei Chen", variant_name: "Pro Monthly", status: "active", mrr: "29", payment_method: "card", country: "TW" },
      { user_email: "sam@cloudops.co.uk", user_name: "Sam Taylor", variant_name: "Team Monthly", status: "active", mrr: "79", payment_method: "card", country: "GB" },
      { user_email: "omar@cairo.eg", user_name: "Omar Hassan", variant_name: "Starter Monthly", status: "active", mrr: "15", payment_method: "paypal", country: "EG" }
    ];
    store.orders = [
      { order_number: "1001", total_usd: "29.00" },
      { order_number: "1002", total_usd: "79.00" },
      { order_number: "1003", total_usd: "29.00" },
      { order_number: "1004", total_usd: "49.00" },
      { order_number: "1005", total_usd: "15.00" }
    ];
    store.licenses = [
      { key: "LSQ-9F3A-8821-K9P2-0011", status: "active", user_email: "alex@acme.io", product_name: "Desktop Pro", activation_limit: "3", instances_count: "2", expires_at: "" },
      { key: "LSQ-7C1D-4490-M4R8-0042", status: "active", user_email: "priya@devstudio.in", product_name: "Desktop Pro", activation_limit: "5", instances_count: "4", expires_at: "" },
      { key: "LSQ-2B8E-1105-X7T1-0098", status: "active", user_email: "sam@cloudops.co.uk", product_name: "CLI Unlimited", activation_limit: "10", instances_count: "3", expires_at: "" }
    ];
    store.affiliates = [
      { user_name: "Indie Newsletter", user_email: "partner@indienews.dev", status: "active", total_earnings: "1420.00", unpaid_earnings: "215.50" },
      { user_name: "SaaS YouTuber", user_email: "creator@saasreview.io", status: "active", total_earnings: "890.00", unpaid_earnings: "94.00" }
    ];
    runAudit();
  }

  // File drop & picker
  async function handleFiles(fileList) {
    for (const file of Array.from(fileList)) {
      const text = await file.text();
      const parsed = parseCsv(text);
      if (parsed.records.length === 0) continue;
      const bucket = classifyCsv(file.name, parsed.headers);
      store[bucket] = store[bucket].concat(parsed.records);
      store.filesLoaded.push(`${file.name} (${bucket})`);
    }
    if (store.filesLoaded.length > 0) runAudit();
  }

  const dropZone = document.getElementById("dropZone");
  const csvInput = document.getElementById("csvInput");
  dropZone.addEventListener("click", () => csvInput.click());
  dropZone.addEventListener("dragover", e => { e.preventDefault(); dropZone.classList.add("drag-over"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag-over"));
  dropZone.addEventListener("drop", e => {
    e.preventDefault();
    dropZone.classList.remove("drag-over");
    if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
  });
  csvInput.addEventListener("change", e => {
    if (e.target.files.length) handleFiles(e.target.files);
  });

  document.getElementById("loadSampleBtn").addEventListener("click", e => {
    e.stopPropagation();
    loadSampleStore();
  });

  document.getElementById("unlockProBtn").addEventListener("click", () => {
    const key = (document.getElementById("licenseKeyInput").value || "").trim();
    if (key.length >= 8 && /^[A-Za-z0-9\-_]+$/.test(key)) {
      isPro = true;
      localStorage.setItem("lemonexit_pro_unlocked", "1");
      applyConfig();
      alert("LemonExit Pro unlocked locally! All CSV & PayPal outreach exports are now enabled.");
    } else {
      alert("Please enter a valid SellApp license key (8+ alphanumeric characters).");
    }
  });

  runFeeComparison();
})();
