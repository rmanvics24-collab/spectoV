const $ = (sel) => document.querySelector(sel);
const inr = (n) => "₹" + n.toLocaleString("en-IN");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const query = (o) => "?" + new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString();

const state = { role: "support", view: "catalog", params: {}, selected: [], run: null };
let ROLES = {};
let busy = false;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-Role": state.role },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  a.click();
}

const EXAMPLES = [
  "compare the ovens",
  "why did Saffron Table's payment fail",
  "retry payment PAY-1020",
  "retry payment PAY-1022",
  "refund payment PAY-1015",
  "sales report for last month and export it",
  "orders on hold",
  "open payments",
];

async function start(text) {
  if (busy || !text.trim()) return;
  try {
    const screen = { view: state.view, params: state.params, selected: state.selected };
    state.run = await api("POST", "/api/intent", { text, screen });
    drawRail();
    if (state.run.status === "ready") await execute();
    if (state.run.intent === "compare" && state.run.status.startsWith("done")) state.selected = [];
  } catch (err) {
    alert(err.message);
  }
}

async function execute() {
  if (busy) return;
  busy = true;
  try {
    const id = state.run.id;
    for (let n = 0; n < state.run.steps.length; n++) {
      if (state.run.steps[n].status === "skipped") continue;
      if (state.run.steps[n].status !== "waiting") break;

      state.run.steps[n].status = "running";
      drawRail();
      const out = await api("POST", `/api/runs/${id}/steps/${n}`);
      state.run = out.run;

      if (out.screen) {
        await go(out.screen.view, out.screen.params);
        const ok = document.querySelectorAll(out.screen.selector).length === out.screen.count;
        state.run = await api("POST", `/api/runs/${id}/steps/${n}/confirm`, { ok });
      }
      const step = state.run.steps[n];
      if (step.file) download(step.file.name, step.file.text);
      drawRail();
      if (step.status !== "done") break;
    }
  } catch (err) {
    alert(err.message);
  }
  busy = false;
  await render();
}

async function undo() {
  if (busy) return;
  try {
    state.run = await api("POST", `/api/runs/${state.run.id}/undo`);
  } catch (err) {
    alert(err.message);
  }
  await render();
}

async function go(view, params = {}) {
  state.view = view;
  state.params = params;
  await render();
}

const tag = (s) => `<span class="tag ${s.replace(" ", "-")}">${s}</span>`;

const SCREENS = {
  async catalog() {
    const products = await api("GET", "/api/products");
    const body = products.map((p) => `
      <tr>
        <td><input type="checkbox" data-sku="${p.sku}" ${state.selected.includes(p.sku) ? "checked" : ""}></td>
        <td class="mono">${p.sku}</td><td>${p.name}</td><td>${p.category}</td>
        <td class="n">${inr(p.price)}</td><td class="n">${p.power} kW</td><td class="n">${p.warranty} mo</td><td class="n">${p.stock}</td>
      </tr>`).join("");
    return `
      <header><h1>Catalogue</h1>
        <button data-say="compare ${state.selected.join(" ")}" ${state.selected.length < 2 ? "disabled" : ""}>Compare selected (${state.selected.length})</button>
      </header>
      <table><tr><th></th><th>SKU</th><th>Product</th><th>Category</th><th class="n">Price</th><th class="n">Power</th><th class="n">Warranty</th><th class="n">Stock</th></tr>${body}</table>`;
  },

  async compare() {
    const items = await api("GET", "/api/products?skus=" + (state.params.skus || []).join(","));
    const specs = [["Price", (p) => inr(p.price)], ["Power", (p) => p.power + " kW"], ["Warranty", (p) => p.warranty + " months"], ["In stock", (p) => p.stock]];
    return `
      <header><h1>Compare</h1><button data-go="catalog">Back to catalogue</button></header>
      <table>
        <tr><th></th>${items.map((p) => `<th data-sku="${p.sku}">${p.name}</th>`).join("")}</tr>
        ${specs.map(([label, value]) => `<tr><td class="muted">${label}</td>${items.map((p) => `<td>${value(p)}</td>`).join("")}</tr>`).join("")}
      </table>`;
  },

  async orders() {
    const f = state.params;
    const orders = await api("GET", "/api/orders" + query(f));
    const body = orders.map((o) => `
      <tr data-order="${o.id}">
        <td class="mono">${o.id}</td><td>${o.date}</td><td>${o.customer}</td><td class="mono">${o.sku} x ${o.qty}</td>
        <td class="n">${inr(o.total)}</td><td>${tag(o.status)}</td>
        <td><button class="link mono" data-pay="${o.payment_id}">${o.payment_id}</button></td>
      </tr>`).join("");
    const active = [f.status, f.customer, f.from && `${f.from} to ${f.to}`].filter(Boolean).join(" / ") || "none";
    return `
      <header><h1>Orders</h1><button data-go="orders">Clear filters</button></header>
      <p class="muted">Filters: ${active}</p>
      <table><tr><th>Order</th><th>Date</th><th>Customer</th><th>Item</th><th class="n">Total</th><th>Status</th><th>Payment</th></tr>
      ${body || `<tr><td colspan="7" class="muted">No orders match.</td></tr>`}</table>`;
  },

  async payments() {
    const list = await api("GET", "/api/payments");
    const body = list.map((p) => `
      <tr class="pick ${p.id === state.params.id ? "sel" : ""}" data-pay="${p.id}">
        <td class="mono">${p.id}</td><td>${p.date}</td><td>${p.customer}</td><td class="n">${inr(p.amount)}</td><td>${tag(p.status)}</td>
      </tr>`).join("");

    let detail = `<div class="detail muted">Pick a payment to see its details.</div>`;
    if (state.params.id) {
      const p = await api("GET", "/api/payments/" + state.params.id);
      const buttons = p.status === "failed"
        ? `<button data-say="why did payment ${p.id} fail">Explain failure</button>
           <button data-say="retry payment ${p.id}">Retry charge</button>
           <button data-say="send payment link for ${p.id}">Send link</button>`
        : p.status === "captured" ? `<button data-say="refund payment ${p.id}">Refund</button>` : "";
      detail = `
        <div class="detail" data-open="${p.id}">
          <h2 class="mono">${p.id}</h2>
          <p class="big">${inr(p.amount)} ${tag(p.status)}</p>
          <p class="muted">${p.customer} / ${p.order_id} / ${p.date}</p>
          ${p.failure ? `<div class="why"><b>${p.code}</b><p>${p.failure.cause}</p><p>${p.failure.fix}</p></div>` : ""}
          <h3>Gateway log</h3>
          <ol class="events">${p.log.map((line) => `<li>${line}</li>`).join("")}</ol>
          <div class="row">${buttons}</div>
        </div>`;
    }
    return `
      <header><h1>Payments</h1></header>
      <div class="split">
        <div class="scroll"><table><tr><th>Payment</th><th>Date</th><th>Customer</th><th class="n">Amount</th><th>Status</th></tr>${body}</table></div>
        ${detail}
      </div>`;
  },

  async reports() {
    const r = await api("GET", "/api/report" + query(state.params));
    const peak = Math.max(1, ...Object.values(r.byCategory));
    const cats = Object.entries(r.byCategory).map(([cat, value]) => `
      <tr><td style="width:120px">${cat}</td><td><div class="bar" style="width:${(value / peak) * 100}%"></div></td><td class="n">${inr(value)}</td></tr>`).join("");
    const count = r.orders.length;
    return `
      <header><h1>Sales report</h1><button data-say="export sales report for ${r.label || "last 30 days"}">Export CSV</button></header>
      <div data-report="${r.from}_${r.to}">
        <p class="muted">${r.label || "custom"}: ${r.from} to ${r.to}</p>
        <div class="figures">
          <div><span>Revenue</span><b>${inr(r.total)}</b></div>
          <div><span>Paid orders</span><b>${count}</b></div>
          <div><span>Average order</span><b>${inr(count ? Math.round(r.total / count) : 0)}</b></div>
        </div>
        <h3>By category</h3>
        <table>${cats || `<tr><td class="muted">No paid orders in this period.</td></tr>`}</table>
      </div>`;
  },

  async trail() {
    const events = await api("GET", "/api/audit");
    const body = events.map((e) => `
      <tr><td class="n">${e.n}</td><td class="mono">${e.time}</td><td class="mono">${e.run}</td><td>${e.who}</td><td class="mono">${e.event}</td><td>${esc(e.detail)}</td></tr>`).join("");
    return `
      <header><h1>Action trail</h1></header>
      <table><tr><th>#</th><th>Time</th><th>Run</th><th>Who</th><th>Event</th><th>Detail</th></tr>
      ${body || `<tr><td colspan="6" class="muted">Nothing has happened yet.</td></tr>`}</table>`;
  },
};

const MARK = { waiting: "○", running: "◐", checking: "◐", done: "●", skipped: "–", failed: "✕", blocked: "⊘" };

function drawRail() {
  const run = state.run;
  const tryList = (title) => `<h3>${title}</h3>` + EXAMPLES.map((x) => `<button class="example" data-say="${esc(x)}">${esc(x)}</button>`).join("");

  if (!run) {
    $("#rail").innerHTML = `
      <h2>Workflow</h2>
      <p class="muted">Type or speak what you need. The plan, each permission check and each verification will appear here.</p>
      ${tryList("Try")}`;
    return;
  }

  const facts = [
    ["intent", run.intent], ["payment", run.found.paymentId], ["customer", run.found.customer],
    ["products", run.found.products.join(", ")], ["period", run.found.period && run.found.period.label], ["status", run.found.status],
  ].filter((f) => f[1]);

  const changeLabel = (s) => (run.undone ? "Reverted in the database" : s.status === "done" ? "Changed in the database" : "Will change in the database");

  const steps = run.steps.map((s) => `
    <li class="step ${s.status}">
      <span class="mark">${MARK[s.status]}</span>
      <div>
        <b>${s.label}</b>
        <div class="perm ${s.allowed ? "" : "no"}">${s.perm} ${s.allowed ? "allowed" : "denied"}${s.writes ? " / changes data" : ""}</div>
        ${s.changes.length ? `<div class="perm">${changeLabel(s)}</div>` : ""}
        ${s.changes.map((c) => `<div class="diff">${c.where} . ${c.field}: <span class="old">${c.from}</span> → <span class="new">${c.to}</span></div>`).join("")}
        ${s.tries.map((t) => `<div class="try">${esc(t)}</div>`).join("")}
        ${s.result ? `<div>${esc(s.result)}</div>` : ""}
        ${s.status === "done" ? `<div class="ok">Verified: ${s.check}</div>` : ""}
        ${s.error ? `<div class="bad">${esc(s.error)}</div>` : ""}
      </div>
    </li>`).join("");

  const canUndo = run.status === "done" && run.steps.some((s) => s.before);
  const waiting = run.status.startsWith("waiting");
  const inProgress = busy || waiting || run.status === "ready" || run.status === "running";

  $("#rail").innerHTML = `
    <h2>Workflow <span class="mono muted">${run.id}</span></h2>
    <p class="said">${esc(run.text)}</p>
    <div class="facts">${facts.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("")}</div>
    ${run.found.assumed ? `<p class="try">${run.found.assumed}</p>` : ""}
    ${steps ? `<h3>Plan, ${run.steps.length} steps</h3><ol class="steps">${steps}</ol>` : ""}
    <p class="status">Status: ${run.status}</p>
    ${waiting ? `<button class="go" data-run="1">Run workflow</button>` : ""}
    ${canUndo ? `<button data-undo="1">Undo this workflow</button>` : ""}
    ${run.ask ? `<p>${esc(run.ask.question)}</p>${run.ask.options.map((o) => `<button class="example" data-say="${esc(o)}">${esc(o)}</button>`).join("")}` : ""}
    ${inProgress ? "" : tryList("Try another")}`;
}

async function render() {
  const tab = state.view === "compare" ? "catalog" : state.view;
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("on", b.dataset.go === tab));
  $("#perms").innerHTML = ROLES[state.role].can.map((p) => `<li>${p}</li>`).join("");
  try {
    $("#screen").innerHTML = await SCREENS[state.view]();
  } catch (err) {
    $("#screen").innerHTML = `<p class="denied">${esc(err.message)}</p>`;
  }
  drawRail();
}

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-say],[data-go],[data-pay],[data-run],[data-undo]");
  if (!el) return;
  if (el.dataset.say) { $("#say").value = el.dataset.say; start(el.dataset.say); }
  else if (el.dataset.go) go(el.dataset.go);
  else if (el.dataset.pay) go("payments", { id: el.dataset.pay });
  else if (el.dataset.run) execute();
  else if (el.dataset.undo) undo();
});

document.addEventListener("change", (e) => {
  const sku = e.target.dataset.sku;
  if (!sku) return;
  state.selected = e.target.checked ? [...state.selected, sku] : state.selected.filter((s) => s !== sku);
  render();
});

$("#bar").addEventListener("submit", (e) => { e.preventDefault(); start($("#say").value); });
$("#say").addEventListener("focus", () => { $("#say").value = ""; });

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Speech) {
  $("#mic").style.display = "none";
} else {
  const listener = new Speech();
  listener.lang = "en-IN";
  listener.onresult = (e) => {
    const heard = e.results[0][0].transcript;
    $("#say").value = heard;
    start(heard);
  };
  listener.onend = () => { $("#mic").classList.remove("listening"); };
  listener.onerror = () => { $("#mic").classList.remove("listening"); };
  $("#mic").addEventListener("click", () => {
    try {
      listener.start();
      $("#mic").classList.add("listening");
    } catch (err) {
      return;
    }
  });
}

async function init() {
  ROLES = await api("GET", "/api/roles");
  $("#role").innerHTML = Object.entries(ROLES).map(([id, r]) => `<option value="${id}">${r.name}</option>`).join("");
  $("#role").value = state.role;
  $("#role").addEventListener("change", (e) => { state.role = e.target.value; state.run = null; render(); });
  render();
}
init();
