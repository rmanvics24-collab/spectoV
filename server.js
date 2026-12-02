const express = require("express");
const Database = require("better-sqlite3");
const path = require("path");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };
const inr = (n) => "₹" + n.toLocaleString("en-IN");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const problem = (message, extra) => Object.assign(new Error(message), extra);

const db = new Database("shop.db");
const rows = (sql, ...values) => db.prepare(sql).all(...values);
const row = (sql, ...values) => db.prepare(sql).get(...values);
const change = (sql, ...values) => db.prepare(sql).run(...values);

const PRODUCTS = [
  ["OV-C6", "Arden C6 Convection Oven", "oven", 148000, 9, 24, 7],
  ["OV-C10", "Arden C10 Convection Oven", "oven", 236000, 15.5, 24, 3],
  ["OV-D2", "Kestrel 2-Deck Oven", "oven", 189000, 12, 18, 4],
  ["MX-P20", "Brio 20 Planetary Mixer", "mixer", 62000, 1.1, 12, 12],
  ["MX-P30", "Brio 30 Planetary Mixer", "mixer", 84000, 1.5, 12, 9],
  ["MX-S50", "Tallis Spiral Mixer", "mixer", 131000, 3, 18, 2],
  ["FR-T16", "Norde Twin Fryer", "fryer", 54000, 12, 12, 15],
  ["FR-S10", "Norde Single Fryer", "fryer", 31000, 6, 12, 22],
];
const CUSTOMERS = ["Saffron Table", "Harbour Grill", "Blue Lotus Catering", "Mill Street Bakery"];
const FAILED = { 17: "CARD_EXPIRED", 20: "GATEWAY_TIMEOUT", 22: "INSUFFICIENT_FUNDS" };

const addLog = (paymentId, entry) => change("INSERT INTO payment_log (payment_id, entry) VALUES (?,?)", paymentId, entry);

function seed() {
  db.exec(`
    DROP TABLE IF EXISTS products;  DROP TABLE IF EXISTS orders;  DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS payment_log;  DROP TABLE IF EXISTS audit;
    CREATE TABLE products (sku TEXT PRIMARY KEY, name TEXT, category TEXT, price INTEGER, power REAL, warranty INTEGER, stock INTEGER);
    CREATE TABLE orders (id TEXT PRIMARY KEY, date TEXT, customer TEXT, sku TEXT, qty INTEGER, total INTEGER, status TEXT, payment_id TEXT);
    CREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT, customer TEXT, amount INTEGER, date TEXT, status TEXT, code TEXT, attempts INTEGER DEFAULT 0, link_sent INTEGER DEFAULT 0);
    CREATE TABLE payment_log (id INTEGER PRIMARY KEY AUTOINCREMENT, payment_id TEXT, entry TEXT);
    CREATE TABLE audit (n INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, run TEXT, who TEXT, event TEXT, detail TEXT);
  `);
  PRODUCTS.forEach((p) => change("INSERT INTO products VALUES (?,?,?,?,?,?,?)", ...p));

  for (let i = 1; i <= 24; i++) {
    const age = (24 - i) * 3;
    const [sku, , , price] = PRODUCTS[(i * 3) % PRODUCTS.length];
    const qty = 1 + (i % 3);
    const code = FAILED[i] || null;
    const orderId = "ORD-" + (2000 + i);
    const payId = "PAY-" + (1000 + i);
    const customer = CUSTOMERS[i % 4];
    const status = code ? "on hold" : age > 6 ? "delivered" : "shipped";
    change("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?)", orderId, daysAgo(age), customer, sku, qty, price * qty, status, payId);
    change("INSERT INTO payments (id, order_id, customer, amount, date, status, code) VALUES (?,?,?,?,?,?,?)",
      payId, orderId, customer, price * qty, daysAgo(age), code ? "failed" : "captured", code);
    addLog(payId, "charge created");
    addLog(payId, code ? "charge failed: " + code : "charge captured");
  }
}
seed();

const ROLES = {
  finance: { name: "Dev Arora (Finance)", can: ["catalog.read", "orders.read", "payments.read", "payments.retry", "payments.refund", "reports.read", "reports.export", "audit.read"] },
  support: { name: "Kabir Sethi (Support)", can: ["catalog.read", "orders.read", "payments.read", "payments.retry", "reports.read", "audit.read"] },
  viewer: { name: "Anya Paul (Read-only)", can: ["catalog.read", "orders.read", "audit.read"] },
};
const can = (role, perm) => ROLES[role].can.includes(perm);
const roleOf = (req) => (ROLES[req.get("X-Role")] ? req.get("X-Role") : "viewer");

function allow(req, res, perm) {
  if (can(roleOf(req), perm)) return true;
  res.status(403).json({ error: `This is not available to your role (needs ${perm}).` });
  return false;
}

function log(run, role, event, detail) {
  const time = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" });
  change("INSERT INTO audit (time, run, who, event, detail) VALUES (?,?,?,?,?)", time, run.id, ROLES[role].name, event, detail);
}

const FAILURES = {
  GATEWAY_TIMEOUT: { cause: "The bank did not answer in time. No money moved.", fix: "Retry the charge.", retryable: true },
  INSUFFICIENT_FUNDS: { cause: "The customer's account did not have enough balance.", fix: "Send a payment link instead.", retryable: false },
  CARD_EXPIRED: { cause: "The saved card is past its expiry date.", fix: "Send a payment link so they can use a new card.", retryable: false },
};

const allProducts = () => rows("SELECT * FROM products");
const payment = (id) => row("SELECT * FROM payments WHERE id = ?", id || "");
const orderStatus = (id) => row("SELECT status FROM orders WHERE id = ?", id).status;
const paymentLog = (id) => rows("SELECT entry FROM payment_log WHERE payment_id = ? ORDER BY id", id).map((r) => r.entry);

function snapshot(paymentId) {
  const p = payment(paymentId);
  return { paymentId: p.id, orderId: p.order_id, status: p.status, attempts: p.attempts, link_sent: p.link_sent, orderStatus: orderStatus(p.order_id) };
}

function matchOrders(f) {
  const where = [];
  const values = [];
  if (f.status) { where.push("status = ?"); values.push(f.status); }
  if (f.customer) { where.push("customer = ?"); values.push(f.customer); }
  if (f.from) { where.push("date >= ?"); values.push(f.from); }
  if (f.to) { where.push("date <= ?"); values.push(f.to); }
  const filter = where.length ? "WHERE " + where.join(" AND ") : "";
  return rows(`SELECT * FROM orders ${filter} ORDER BY id DESC`, ...values);
}

function salesReport(from, to) {
  const orders = rows(`
    SELECT o.*, p.category FROM orders o
    JOIN payments pay ON pay.id = o.payment_id
    JOIN products p ON p.sku = o.sku
    WHERE o.date BETWEEN ? AND ? AND pay.status = 'captured'
    ORDER BY o.id`, from, to);
  const byCategory = {};
  orders.forEach((o) => { byCategory[o.category] = (byCategory[o.category] || 0) + o.total; });
  return { orders, byCategory, total: orders.reduce((sum, o) => sum + o.total, 0) };
}

async function gatewayCharge(p) {
  await wait(600);
  change("UPDATE payments SET attempts = attempts + 1 WHERE id = ?", p.id);
  if (p.code === "GATEWAY_TIMEOUT" && payment(p.id).attempts === 1) {
    addLog(p.id, "retry failed: bank timeout");
    throw problem("The bank did not respond (timeout)", { retry: true });
  }
  change("UPDATE payments SET status = 'captured' WHERE id = ?", p.id);
  change("UPDATE orders SET status = 'processing' WHERE id = ?", p.order_id);
  addLog(p.id, "retry succeeded: captured");
}

const EXAMPLES = ["compare the ovens", "why did Saffron Table's payment fail", "sales report for last month", "open payments"];
const PHRASE = {
  refund: "refund payment ID", retry: "retry payment ID",
  sendLink: "send payment link for ID", diagnose: "why did payment ID fail",
};

const SCREENS = {
  catalog: { words: ["catalogue", "catalog", "products", "product list"], perm: "catalog.read" },
  orders: { words: ["orders", "order list"], perm: "orders.read" },
  payments: { words: ["payments", "payment list"], perm: "payments.read" },
  reports: { words: ["reports"], perm: "reports.read" },
  trail: { words: ["action trail", "audit trail", "audit log", "trail", "history"], perm: "audit.read" },
};
const NAV = /^(?:please )?(?:open|go to|goto|take me to|navigate to|switch to|show me|show)\s+(?:the |my )?(.+?)(?:\s+(?:page|screen|tab))?[.!]?$/;

function readPeriod(t) {
  const now = new Date();
  if (t.includes("last month")) {
    return { from: iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: iso(new Date(now.getFullYear(), now.getMonth(), 0)), label: "last month" };
  }
  if (t.includes("this month")) {
    return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: iso(now), label: "this month" };
  }
  const m = t.match(/last (\d+) days/);
  if (m) return { from: daysAgo(Number(m[1])), to: iso(now), label: `last ${m[1]} days` };
  return null;
}

function understand(text, screen, role) {
  const t = text.toLowerCase().trim();
  const params = screen.params || {};
  const found = { products: [] };

  let intent = "unknown";
  if (/refund/.test(t)) intent = "refund";
  else if (/retry|charge again|try again/.test(t)) intent = "retry";
  else if (/payment link|pay link/.test(t)) intent = "sendLink";
  else if (/why|fail|declin/.test(t)) intent = "diagnose";
  else if (/compar|\bvs\b/.test(t)) intent = "compare";
  else if (/report|sales|revenue/.test(t)) intent = "report";
  else if (/order/.test(t)) intent = "orders";

  const nav = t.match(NAV);
  const target = nav && Object.keys(SCREENS).find((k) => SCREENS[k].words.includes(nav[1]));
  if (target) {
    intent = "navigate";
    found.screen = target;
  }

  const pay = t.match(/pay(?:ment)?[\s-]*(\d{4})/);
  if (pay) found.paymentId = "PAY-" + pay[1];
  else if (/\b(this|that|it)\b/.test(t) && screen.view === "payments" && params.id) found.paymentId = params.id;

  found.customer = CUSTOMERS.find((c) => t.includes(c.split(" ")[0].toLowerCase()));
  found.period = readPeriod(t);
  found.status = ["on hold", "delivered", "shipped"].find((s) => t.includes(s));
  found.export = /export|csv|download/.test(t);

  let products = allProducts().filter((p) => t.includes(p.sku.toLowerCase()) || t.includes(p.category));
  if (products.length < 2 && /\b(these|selected|them)\b/.test(t)) {
    products = allProducts().filter((p) => (screen.selected || []).includes(p.sku));
  }
  found.products = products.map((p) => p.sku);

  let ask = null;
  if (intent === "unknown") {
    ask = { question: "I could not match that to anything this app can do. Try one of these.", options: EXAMPLES };
  }
  if (PHRASE[intent] && !found.paymentId && can(role, "payments.read")) {
    const wanted = intent === "refund" ? "captured" : "failed";
    const who = found.customer || null;
    const matches = rows("SELECT id FROM payments WHERE status = ? AND (? IS NULL OR customer = ?) ORDER BY id", wanted, who, who);
    if (matches.length === 1 && wanted === "failed") found.paymentId = matches[0].id;
    else ask = { question: "Which payment do you mean?", options: matches.slice(-4).map((p) => PHRASE[intent].replace("ID", p.id)) };
  }
  if (intent === "compare" && found.products.length < 2) {
    ask = { question: "Which products should I compare?", options: ["compare the ovens", "compare the mixers", "compare the fryers"] };
  }
  if (intent === "report" && !found.period) {
    found.period = { from: daysAgo(30), to: daysAgo(0), label: "last 30 days" };
    found.assumed = "No period given, so I used the last 30 days.";
  }
  return { intent, found, ask };
}

const ACTIONS = {
  findProducts: {
    label: "Find the products", perm: "catalog.read", needs: [], gives: ["products"],
    run(ctx) {
      ctx.products = allProducts().filter((p) => ctx.found.products.includes(p.sku)).slice(0, 4);
      return ctx.products.map((p) => p.name).join(", ");
    },
    check: (ctx) => ["at least two products found in the database", ctx.products.length >= 2],
  },
  showCompare: {
    label: "Open them side by side", perm: "catalog.read", needs: ["products"], gives: ["compare.visible"],
    screen: (ctx) => ({ view: "compare", params: { skus: ctx.products.map((p) => p.sku) },
      selector: "#screen th[data-sku]", count: ctx.products.length, what: "one column on screen per product" }),
  },
  findPayment: {
    label: "Look up the payment", perm: "payments.read", needs: [], gives: ["payment"],
    run(ctx) {
      const p = payment(ctx.found.paymentId);
      if (!p) throw problem("There is no payment " + (ctx.found.paymentId || "with that number") + ".");
      ctx.paymentId = p.id;
      return `${p.id}: ${inr(p.amount)} from ${p.customer}, status ${p.status}`;
    },
    check: (ctx) => ["the linked order exists", !!row("SELECT id FROM orders WHERE payment_id = ?", ctx.paymentId)],
  },
  readGatewayLog: {
    label: "Read the gateway log", perm: "payments.read", needs: ["payment"], gives: ["gateway.log"],
    run(ctx) { const l = paymentLog(ctx.paymentId); return `${l.length} entries, last one: ${l[l.length - 1]}`; },
    check: (ctx) => ["the log is not empty", paymentLog(ctx.paymentId).length > 0],
  },
  explainFailure: {
    label: "Work out the cause", perm: "payments.read", needs: ["gateway.log"], gives: ["diagnosis"],
    run(ctx) {
      const p = payment(ctx.paymentId);
      if (p.status !== "failed") return `This payment did not fail. It is ${p.status}.`;
      return `${p.code}. ${FAILURES[p.code].cause} ${FAILURES[p.code].fix}`;
    },
    check: (ctx) => { const p = payment(ctx.paymentId); return ["the failure code is a known one", p.status !== "failed" || !!FAILURES[p.code]]; },
  },
  chargeAgain: {
    label: "Charge again", perm: "payments.retry", writes: true, needs: ["payment"], gives: ["payment.captured"],
    preview(found) {
      const p = payment(found.paymentId);
      if (!p || p.status !== "failed" || !FAILURES[p.code].retryable) return [];
      return [
        { where: "payments / " + p.id, field: "status", from: p.status, to: "captured" },
        { where: "orders / " + p.order_id, field: "status", from: orderStatus(p.order_id), to: "processing" },
      ];
    },
    async run(ctx) {
      const p = payment(ctx.paymentId);
      if (p.status !== "failed") throw problem(`Only failed payments can be retried. ${p.id} is ${p.status}.`);
      if (!FAILURES[p.code].retryable) {
        throw problem(`${p.code}: retrying would fail the same way.`, { options: ["send payment link for " + p.id] });
      }
      await gatewayCharge(p);
      return `${inr(p.amount)} captured`;
    },
    check: (ctx) => {
      const p = payment(ctx.paymentId);
      return ["database shows payment captured and order off hold", p.status === "captured" && orderStatus(p.order_id) === "processing"];
    },
  },
  refundPayment: {
    label: "Refund the customer", perm: "payments.refund", writes: true, needs: ["payment"], gives: ["payment.refunded"],
    preview(found) {
      const p = payment(found.paymentId);
      if (!p || p.status !== "captured") return [];
      return [
        { where: "payments / " + p.id, field: "status", from: p.status, to: "refunded" },
        { where: "orders / " + p.order_id, field: "status", from: orderStatus(p.order_id), to: "cancelled" },
      ];
    },
    run(ctx) {
      const p = payment(ctx.paymentId);
      if (p.status !== "captured") throw problem(`Only captured payments can be refunded. ${p.id} is ${p.status}.`);
      change("UPDATE payments SET status = 'refunded' WHERE id = ?", p.id);
      change("UPDATE orders SET status = 'cancelled' WHERE id = ?", p.order_id);
      addLog(p.id, "refunded " + inr(p.amount));
      return `${inr(p.amount)} refunded to ${p.customer}`;
    },
    check: (ctx) => ["database shows the payment as refunded", payment(ctx.paymentId).status === "refunded"],
  },
  sendLink: {
    label: "Send a payment link", perm: "payments.retry", writes: true, needs: ["payment"], gives: ["link.sent"],
    preview(found) {
      const p = payment(found.paymentId);
      if (!p || p.status !== "failed") return [];
      return [{ where: "payments / " + p.id, field: "link_sent", from: "no", to: "yes" }];
    },
    run(ctx) {
      const p = payment(ctx.paymentId);
      if (p.status !== "failed") throw problem(`A payment link is only for failed payments. ${p.id} is ${p.status}.`);
      change("UPDATE payments SET link_sent = 1 WHERE id = ?", p.id);
      addLog(p.id, "payment link sent to " + p.customer);
      return "Link sent to " + p.customer;
    },
    check: (ctx) => ["link is recorded on the payment", payment(ctx.paymentId).link_sent === 1],
  },
  showPayment: {
    label: "Open the payment", perm: "payments.read", needs: ["payment"], gives: ["payment.visible"],
    screen: (ctx) => ({ view: "payments", params: { id: ctx.paymentId },
      selector: `#screen [data-open="${ctx.paymentId}"]`, count: 1, what: "the payment is open on screen" }),
  },
  buildReport: {
    label: "Add up paid orders", perm: "reports.read", needs: [], gives: ["report"],
    run(ctx) {
      ctx.report = salesReport(ctx.found.period.from, ctx.found.period.to);
      if (ctx.report.orders.length === 0) {
        throw problem("There are no paid orders in that period.", { options: ["sales report for the last 30 days"] });
      }
      return `${ctx.report.orders.length} paid orders, ${inr(ctx.report.total)}`;
    },
    check: (ctx) => ["category subtotals add up to the total",
      Object.values(ctx.report.byCategory).reduce((a, b) => a + b, 0) === ctx.report.total],
  },
  showReport: {
    label: "Open the report", perm: "reports.read", needs: ["report"], gives: ["report.visible"],
    screen: (ctx) => ({ view: "reports", params: ctx.found.period,
      selector: `#screen [data-report="${ctx.found.period.from}_${ctx.found.period.to}"]`, count: 1, what: "the report for this period is on screen" }),
  },
  exportCsv: {
    label: "Export as CSV", perm: "reports.export", needs: ["report"], gives: ["report.exported"],
    run(ctx, step) {
      ctx.lines = ["order,date,customer,sku,qty,total"]
        .concat(ctx.report.orders.map((o) => [o.id, o.date, o.customer, o.sku, o.qty, o.total].join(",")));
      step.file = { name: `sales_${ctx.found.period.from}_${ctx.found.period.to}.csv`, text: ctx.lines.join("\n") };
      return "Created " + step.file.name;
    },
    check: (ctx) => ["file has one line per order plus a header", ctx.lines.length === ctx.report.orders.length + 1],
  },
  filterOrders: {
    label: "Filter the orders", perm: "orders.read", needs: [], gives: ["orders"],
    run(ctx) {
      const period = ctx.found.period || {};
      ctx.filters = { status: ctx.found.status, customer: ctx.found.customer, from: period.from, to: period.to };
      ctx.orders = matchOrders(ctx.filters);
      return ctx.orders.length + " orders match";
    },
    check: (ctx) => {
      const f = ctx.filters;
      const allMatch = ctx.orders.every((o) =>
        (!f.status || o.status === f.status) &&
        (!f.customer || o.customer === f.customer) &&
        (!f.from || o.date >= f.from) &&
        (!f.to || o.date <= f.to));
      return ["every returned order matches the filter", allMatch];
    },
  },
  showOrders: {
    label: "Show the matches", perm: "orders.read", needs: ["orders"], gives: ["orders.visible"],
    screen: (ctx) => ({ view: "orders", params: ctx.filters,
      selector: "#screen tr[data-order]", count: ctx.orders.length, what: "the screen lists the same number of orders" }),
  },
  openScreen: {
    label: "Open the screen", perm: (found) => SCREENS[found.screen].perm, needs: [], gives: ["screen.visible"],
    screen: (ctx) => {
      const view = ctx.found.screen;
      const marks = {
        catalog: ["#screen input[data-sku]", allProducts().length],
        orders: ["#screen tr[data-order]", matchOrders({}).length],
        payments: ["#screen tr[data-pay]", rows("SELECT id FROM payments").length],
        reports: ["#screen [data-report]", 1],
        trail: ['#nav button.on[data-go="trail"]', 1],
      };
      return { view, params: {}, selector: marks[view][0], count: marks[view][1], what: `the ${view} screen is showing its data` };
    },
  },
};

const GOALS = {
  compare: ["compare.visible"],
  diagnose: ["diagnosis", "payment.visible"],
  retry: ["payment.captured", "payment.visible"],
  refund: ["payment.refunded", "payment.visible"],
  sendLink: ["link.sent", "payment.visible"],
  report: ["report.visible"],
  orders: ["orders.visible"],
  navigate: ["screen.visible"],
};

function goalsFor(intent, found) {
  const goals = GOALS[intent].slice();
  if (intent === "report" && found.export) goals.push("report.exported");
  return goals;
}

function factsOnScreen(found, screen) {
  const params = screen.params || {};
  const same = (a, b) => a.slice().sort().join() === b.slice().sort().join();
  const facts = [];
  if (screen.view === "payments" && found.paymentId && params.id === found.paymentId) facts.push("payment.visible");
  if (screen.view === "compare" && found.products.length >= 2 && same(params.skus || [], found.products)) facts.push("compare.visible");
  if (screen.view === "reports" && found.period && params.from === found.period.from && params.to === found.period.to) facts.push("report.visible");
  if (found.screen && screen.view === found.screen && Object.keys(params).length === 0) facts.push("screen.visible");
  return facts;
}

function plan(goals, known) {
  const have = new Set(known);
  const order = [];
  const need = (fact, trail) => {
    if (have.has(fact)) return;
    const name = Object.keys(ACTIONS).find((k) => ACTIONS[k].gives.includes(fact));
    if (!name || trail.includes(name)) throw new Error("No action can produce " + fact);
    ACTIONS[name].needs.forEach((f) => need(f, trail.concat(name)));
    order.push(name);
    ACTIONS[name].gives.forEach((f) => have.add(f));
  };
  goals.forEach((g) => need(g, []));
  return order;
}

const RUNS = new Map();
let runCount = 0;
const finished = (s) => s.status === "done" || s.status === "skipped";
const publicRun = (run) => ({ ...run, ctx: undefined });

function settle(run, role) {
  const before = run.status;
  const next = run.steps.find((s) => !finished(s));
  if (run.steps.some((s) => s.status === "failed")) run.status = "failed";
  else if (!next) run.status = "done";
  else if (next.status === "blocked") run.status = `stopped: your role does not have ${next.perm}`;
  else run.status = "running";
  if (run.status !== "running" && run.status !== before) log(run, role, "run finished", run.status);
}

app.post("/api/intent", (req, res) => {
  const role = roleOf(req);
  const text = String(req.body.text || "").trim();
  const screen = req.body.screen || {};
  if (!text) return res.status(400).json({ error: "Type what you need." });

  const u = understand(text, screen, role);
  const run = { id: "R" + ++runCount, text, intent: u.intent, found: u.found, ask: u.ask, steps: [], status: "", undone: false, ctx: { found: u.found } };
  RUNS.set(run.id, run);
  log(run, role, "intent received", text);

  if (u.ask) {
    run.status = "needs your input";
    log(run, role, "clarification asked", u.ask.question);
    return res.json(publicRun(run));
  }
  log(run, role, "intent understood", u.intent);

  const goals = goalsFor(u.intent, u.found);
  const known = factsOnScreen(u.found, screen);
  const full = plan(goals, []);
  const shortest = plan(goals, known);

  run.steps = full.map((name) => {
    const a = ACTIONS[name];
    const perm = typeof a.perm === "function" ? a.perm(u.found) : a.perm;
    const allowed = can(role, perm);
    const needed = shortest.includes(name);
    return {
      name, label: a.label, perm, writes: !!a.writes, allowed, tries: [],
      status: !needed ? "skipped" : allowed ? "waiting" : "blocked",
      result: needed ? undefined : "Already true, so this step was not needed",
      changes: a.preview ? a.preview(u.found) : [],
    };
  });
  log(run, role, "goals set", goals.join(", "));
  log(run, role, "plan built", `${shortest.join(" > ") || "nothing to do"} (${shortest.length} of ${full.length} steps needed)`);

  const active = run.steps.filter((s) => s.status !== "skipped");
  active.filter((s) => s.status === "blocked").forEach((s) => log(run, role, "permission denied", `${s.name} needs ${s.perm}`));

  if (active.length === 0) {
    run.status = "done: already on screen, nothing to do";
    log(run, role, "run finished", run.status);
  } else if (active.some((s) => s.writes && !s.allowed)) run.status = "blocked: your role cannot do this, so nothing was run";
  else if (active[0].status === "blocked") run.status = `stopped: your role does not have ${active[0].perm}`;
  else if (active.some((s) => s.writes)) run.status = "waiting for your go-ahead, because this changes data";
  else run.status = "ready";
  res.json(publicRun(run));
});

app.post("/api/runs/:id/steps/:n", async (req, res) => {
  const role = roleOf(req);
  const run = RUNS.get(req.params.id);
  const n = Number(req.params.n);
  const step = run && run.steps[n];
  if (!step || step.status !== "waiting" || !run.steps.slice(0, n).every(finished)) {
    return res.status(409).json({ error: "That step cannot be run right now." });
  }
  const action = ACTIONS[step.name];
  let screen = null;

  if (!can(role, step.perm)) {
    step.status = "blocked";
    step.allowed = false;
    log(run, role, "permission denied", `${step.name} needs ${step.perm}`);
  } else if (action.screen) {
    screen = action.screen(run.ctx);
    step.status = "checking";
    step.check = screen.what;
    step.result = "Screen change sent to the browser";
  } else {
    if (action.writes) step.before = snapshot(run.ctx.paymentId);
    step.status = "running";
    for (let attempt = 1; step.status === "running"; attempt++) {
      try {
        step.result = await action.run(run.ctx, step);
        const [what, ok] = action.check(run.ctx);
        step.check = what;
        if (!ok) throw problem("Check failed: " + what);
        step.status = "done";
        if (action.writes) step.after = snapshot(run.ctx.paymentId);
        log(run, role, "step verified", `${step.name}: ${what}`);
      } catch (err) {
        if (err.retry && attempt < 3) {
          step.tries.push(`Attempt ${attempt} failed: ${err.message}. Tried again.`);
          log(run, role, "attempt failed, retrying", `${step.name}: ${err.message}`);
          await wait(800 * attempt);
        } else {
          step.status = "failed";
          step.error = err.message;
          if (err.options) run.ask = { question: "What would you like to do instead?", options: err.options };
          log(run, role, "step failed", `${step.name}: ${err.message}`);
        }
      }
    }
  }
  settle(run, role);
  res.json({ run: publicRun(run), screen });
});

app.post("/api/runs/:id/steps/:n/confirm", (req, res) => {
  const role = roleOf(req);
  const run = RUNS.get(req.params.id);
  const step = run && run.steps[Number(req.params.n)];
  if (!step || step.status !== "checking") return res.status(409).json({ error: "Nothing to confirm." });
  if (req.body.ok) {
    step.status = "done";
    log(run, role, "screen verified", `${step.name}: ${step.check}`);
  } else {
    step.status = "failed";
    step.error = "The screen did not show what was expected.";
    log(run, role, "step failed", `${step.name}: screen check failed`);
  }
  settle(run, role);
  res.json(publicRun(run));
});

app.post("/api/runs/:id/undo", (req, res) => {
  const role = roleOf(req);
  const run = RUNS.get(req.params.id);
  const step = run && run.steps.find((s) => s.before && s.status === "done");
  if (!step || run.undone) return res.status(409).json({ error: "There is nothing to undo for this run." });
  if (!can(role, step.perm)) return res.status(403).json({ error: `Your role does not have ${step.perm}, so you cannot undo this.` });

  const now = snapshot(step.before.paymentId);
  const a = step.after;
  if (!a || now.status !== a.status || now.orderStatus !== a.orderStatus || now.link_sent !== a.link_sent) {
    log(run, role, "undo refused", `${step.before.paymentId} was changed after this run`);
    return res.status(409).json({ error: "This payment has been changed since this run, so the undo was not applied." });
  }

  const b = step.before;
  change("UPDATE payments SET status = ?, attempts = ?, link_sent = ? WHERE id = ?", b.status, b.attempts, b.link_sent, b.paymentId);
  change("UPDATE orders SET status = ? WHERE id = ?", b.orderStatus, b.orderId);
  addLog(b.paymentId, "undone: restored to " + b.status);

  const restored = payment(b.paymentId).status === b.status;
  run.undone = restored;
  run.status = restored ? "undone: data restored to how it was" : "undo failed";
  log(run, role, "run undone", `${step.name}: ${b.paymentId} restored to ${b.status}`);
  res.json(publicRun(run));
});

app.get("/api/roles", (req, res) => res.json(ROLES));

app.get("/api/products", (req, res) => {
  if (!allow(req, res, "catalog.read")) return;
  const skus = req.query.skus ? req.query.skus.split(",") : null;
  res.json(allProducts().filter((p) => !skus || skus.includes(p.sku)));
});

app.get("/api/orders", (req, res) => {
  if (allow(req, res, "orders.read")) res.json(matchOrders(req.query));
});

app.get("/api/payments", (req, res) => {
  if (allow(req, res, "payments.read")) res.json(rows("SELECT * FROM payments ORDER BY status = 'failed' DESC, id DESC"));
});

app.get("/api/payments/:id", (req, res) => {
  if (!allow(req, res, "payments.read")) return;
  const p = payment(req.params.id);
  if (!p) return res.status(404).json({ error: "No such payment." });
  res.json({ ...p, log: paymentLog(p.id), failure: p.status === "failed" ? FAILURES[p.code] : null });
});

app.get("/api/report", (req, res) => {
  if (!allow(req, res, "reports.read")) return;
  const period = req.query.from ? req.query : { from: daysAgo(30), to: daysAgo(0), label: "last 30 days" };
  res.json({ ...period, ...salesReport(period.from, period.to) });
});

app.get("/api/audit", (req, res) => {
  if (allow(req, res, "audit.read")) res.json(rows("SELECT * FROM audit ORDER BY n DESC"));
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log("WebIntentOS running on http://localhost:" + port));