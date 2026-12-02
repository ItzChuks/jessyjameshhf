// Wallet: every member has a balance (users.wallet_balance) and a ledger (wallet_txs).
// Money comes in through the member's virtual account (see flutterwave.js + the webhook in wallet.pb.js) and goes out for
// fees, joining plans and contributions. All functions here expect to run INSIDE a transaction ($app.runInTransaction),
// so a balance and its ledger line can never disagree.
const R = require(`${__hooks}/rules.js`);
const FEES = { shirt: 5000, join: 3000, clearance: 3500 };   // KEEP IN SYNC with FEES in the frontend app.js
// NOTE: PocketBase's JS engine does not support toLocaleString(locale), so numbers and dates are formatted by hand.
const naira = n => "₦" + String(Math.round(Number(n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayLagos = d => { const l = new Date(d.getTime() + 36e5); return l.getUTCDate() + " " + MONTHS[l.getUTCMonth()]; };

// Adds a ledger line and moves the balance. amount > 0 credits, amount < 0 debits. Throws if the balance would go negative.
function post(app, uid, amount, kind, note, extra = {}) {
  const u = app.findRecordById("users", uid);
  const bal = u.getFloat("wallet_balance") + amount;
  if (amount < 0 && bal < 0 && !extra.allowNegative) throw new BadRequestError("Not enough money in your wallet.");   // only money going OUT can be refused; a credit always goes in (it may just reduce a negative balance). allowNegative: an admin reversing a deposit
  u.set("wallet_balance", bal);
  app.save(u);
  const tx = new Record(app.findCollectionByNameOrId("wallet_txs"));
  tx.set("user", uid); tx.set("type", amount >= 0 ? "credit" : "debit"); tx.set("amount", Math.abs(amount));
  tx.set("balance", bal); tx.set("kind", kind); tx.set("note", note || "");
  if (extra.ref) tx.set("ref", extra.ref);
  if (extra.plan) tx.set("plan", extra.plan);
  if (extra.subscription) tx.set("subscription", extra.subscription);
  app.save(tx);
  return bal;
}
const balanceOf = (app, uid) => app.findRecordById("users", uid).getFloat("wallet_balance");

// Records a verified money-in (top-up). Safe to call twice with the same ref: the second call does nothing. Returns true if credited.
function credit(app, uid, amount, ref, note) {
  if (ref) { try { app.findFirstRecordByData("wallet_txs", "ref", ref); return false; } catch (_) { /* new */ } }
  post(app, uid, amount, "topup", note, { ref });
  return true;
}

// Takes every instalment that is ready from the wallet, oldest deadline first, plan by plan.
// An instalment is ready from the start of its period (daily: midnight, weekly: Monday, monthly: the 1st) and is "late" after its
// deadline, in which case it costs double. When the money runs out, the remaining plans simply wait for the next top-up.
// Returns the number of instalments collected.
// Database timestamps: PocketBase stores dates as "YYYY-MM-DD HH:MM:SS.sssZ", so they compare correctly as text.
const ts = d => d.toISOString().replace("T", " ");
const DONE = "2999-12-31 00:00:00.000Z";          // next_collect of a fully paid plan: the collector never looks at it again
const RECHECK_MS = 6 * 36e5;                      // a plan waiting for a top-up is re-checked after 6 hours (a top-up re-runs collect at once anyway)

// instalments covered by a subscription, counted from its payment history (only used to repair or back-fill paid_count)
const countPaid = (app, sid) => app.findRecordsByFilter("payments", "subscription = {:s} && status != 'rejected'", "", 0, 0, { s: sid }).reduce((a, p) => a + (p.getInt("installments") || 1), 0);
// when the collector should next look at a plan that has "paid" instalments covered
function nextCollect(sub, pl, paid) {
  const n = R.sched(sub, pl).n;
  return paid >= n ? DONE : ts(R.collectAt(sub, pl, paid));
}
// Re-works out paid_count and next_collect from the payment history. Called for plans the collector has never seen (next_collect empty)
// and whenever an admin changes or deletes a payment.
function syncSub(app, subOrId) {
  const s = typeof subOrId === "string" ? app.findRecordById("subscriptions", subOrId) : subOrId;
  let plan; try { plan = app.findRecordById("plans", s.getString("plan")); } catch (_) { return s; }
  const paid = countPaid(app, s.id);
  s.set("paid_count", paid);
  s.set("next_collect", nextCollect({ id: s.id, created: s.getString("created") }, R.planObj(plan), paid));
  app.save(s);
  return s;
}

// Takes every instalment that is ready from the wallet, oldest deadline first, plan by plan.
// An instalment is ready from the start of its period (daily: midnight, weekly: Monday, monthly: the 1st) and is "late" after its
// deadline, in which case it costs double. When the money runs out, the remaining plans simply wait for the next top-up.
// Uses the stored paid_count (no payment history is read) and moves next_collect forward. Returns the number of instalments collected.
function collect(app, uid) {
  const now = new Date();
  const subs = app.findRecordsByFilter("subscriptions", "user = {:u} && status = 'active'", "created", 0, 0, { u: uid });
  const items = [];
  subs.forEach(s => {
    if (s.getString("next_collect") === "") s = syncSub(app, s);           // first visit for this plan
    if (s.getString("next_collect") === DONE) return;                       // fully paid
    let plan; try { plan = app.findRecordById("plans", s.getString("plan")); } catch (_) { return; }
    const pl = R.planObj(plan), sub = { id: s.id, created: s.getString("created"), no_penalty_before: s.getString("no_penalty_before") };
    items.push({ rec: s, sub, pl, plan, paid: s.getInt("paid_count"), start: s.getInt("paid_count"), blocked: false });
  });
  let bal = balanceOf(app, uid), done = 0;
  for (;;) {
    let best = null, bestDue = null;
    items.forEach(it => {
      if (it.blocked) return;
      const st = R.stateFromPaid(it.sub, it.pl, it.paid, now);
      if (!st.left || R.collectAt(it.sub, it.pl, it.paid) > now) return;
      if (!best || st.next < bestDue) { best = it; bestDue = st.next; }
    });
    if (!best) break;
    const st = R.stateFromPaid(best.sub, best.pl, best.paid, now), cost = st.cost(0), late = cost > st.A ? 1 : 0;   // overdue but penalty-free (imported plan) counts as on time
    if (bal < cost) { best.blocked = true; continue; }          // this plan waits for a top-up; the others carry on
    const p = new Record(app.findCollectionByNameOrId("payments"));
    p.set("user", uid); p.set("subscription", best.sub.id); p.set("amount", cost); p.set("status", "confirmed");
    p.set("penalty", late ? cost - st.A : 0); p.set("installments", 1); p.set("late_count", late);
    p.set("note", "Wallet" + (late ? " · late" : ""));
    app.save(p);
    bal = post(app, uid, -cost, "contribution", best.pl.name + (late ? " (late, includes " + naira(cost - st.A) + " penalty)" : st.overdue > 0 ? " (overdue, no penalty)" : ""), { plan: best.plan.id, subscription: best.sub.id });
    best.paid++; done++;
  }
  // store where each plan now stands; a plan waiting for money is looked at again later (or straight away when the member tops up)
  items.forEach(it => {
    let next = nextCollect(it.sub, it.pl, it.paid);
    if (it.blocked) next = ts(new Date(now.getTime() + RECHECK_MS));
    if (it.paid === it.start && it.rec.getString("next_collect") === next) return;
    it.rec.set("paid_count", it.paid); it.rec.set("next_collect", next);
    app.save(it.rec);
  });
  collectClearance(app, uid);                                    // plans whose payments are all complete owe the clearance fee
  return done;
}

// The ₦3,500 clearance fee, taken automatically once a plan's payments are all complete (oldest plan first).
// If the wallet is short the plan simply waits; it is tried again on every top-up and by the collector.
// The payout of a plan cannot be requested until its clearance fee is paid. Plans that already have a payout record
// (requested or paid out before this rule) are left alone.
function collectClearance(app, uid) {
  const subs = app.findRecordsByFilter("subscriptions", "user = {:u} && status = 'active' && clearance_paid_at = '' && next_collect = {:d}", "created", 0, 0, { u: uid, d: DONE });
  let bal = balanceOf(app, uid), n = 0;
  for (const s of subs) {
    if (app.findRecordsByFilter("payouts", "subscription = {:s} && status != 'rejected'", "", 1, 0, { s: s.id }).length) continue;
    if (app.findRecordsByFilter("fees", "subscription = {:s} && type = 'clearance' && status = 'confirmed'", "", 1, 0, { s: s.id }).length) { s.set("clearance_paid_at", ts(new Date())); app.save(s); continue; }
    if (bal < FEES.clearance) break;                            // waits for the next top-up
    let pl = ""; try { pl = app.findRecordById("plans", s.getString("plan")).getString("name"); } catch (_) { }
    bal = post(app, uid, -FEES.clearance, "clearance", "Clearance fee · " + pl + " (all payments complete)", { subscription: s.id });
    s.set("clearance_paid_at", ts(new Date())); app.save(s);
    const f = new Record(app.findCollectionByNameOrId("fees"));
    f.set("user", uid); f.set("type", "clearance"); f.set("amount", FEES.clearance); f.set("status", "confirmed"); f.set("note", "Wallet · taken automatically"); f.set("subscription", s.id);
    app.save(f); n++;
  }
  return n;
}

// ---- plan codes ----
const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";                      // no 0/O or 1/I, so codes are easy to read out
const normCode = c => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^(JJ)?([A-Z0-9]{4})([A-Z0-9]{4})$/, "JJ-$2-$3");
function newCode(app) {
  for (let i = 0; i < 20; i++) {
    const c = "JJ-" + $security.randomStringWithAlphabet(4, CODE_ABC) + "-" + $security.randomStringWithAlphabet(4, CODE_ABC);
    try { app.findFirstRecordByData("subscriptions", "code", c); } catch (_) { return c; }
  }
  throw new Error("Could not create a unique code.");
}
const lastDayLagos = until => { const l = new Date(until.getTime() + 36e5 - 1); return "the end of " + l.getUTCDate() + " " + MONTHS[l.getUTCMonth()] + " " + l.getUTCFullYear(); };   // "until" is the first moment after the last valid day
const whenLagos = d => { const l = new Date(d.getTime() + 36e5); return l.getUTCDate() + " " + MONTHS[l.getUTCMonth()] + " " + l.getUTCFullYear() + ", " + String(l.getUTCHours()).padStart(2, "0") + ":" + String(l.getUTCMinutes()).padStart(2, "0"); };
// The admin "Codes never expire" switch: while on, unused codes stay usable past their last day (their dates are not changed).
function codesNeverExpire(app) { try { return app.findFirstRecordByFilter("app_settings", "id != ''").getBool("codes_never_expire"); } catch (_) { return false; } }
// Where a code stands: { status: valid | used | expired | not_yet | invalid, rec, from, until, message }
function codeState(app, code, now = new Date()) {
  const c = normCode(code);
  let rec; try { rec = app.findFirstRecordByData("subscriptions", "code", c); } catch (_) { return { status: "invalid", code: c, message: "That code does not exist. Check it and try again." }; }
  const from = R.parseTs(rec.getString("code_from")), until = R.parseTs(rec.getString("code_until"));
  let planName = ""; try { planName = app.findRecordById("plans", rec.getString("plan")).getString("name"); } catch (_) { }
  const base = { rec, code: c, from, until, plan: planName, count: 1 };   // one code = one plan
  if (rec.getString("code_used_at")) return Object.assign(base, { status: "used", message: "This code has already been used." });
  if (rec.getString("code_admin") === "used") return Object.assign(base, { status: "used", message: "This code has already been used." });
  if (rec.getString("code_admin") === "expired") return Object.assign(base, { status: "expired", message: "This code has expired." });
  if (rec.getString("status") === "cancelled") return Object.assign(base, { status: "invalid", message: "This code is no longer valid (its plan was cancelled)." });
  const forever = codesNeverExpire(app);
  if (now >= until && !forever) return Object.assign(base, { status: "expired", message: "This code expired at " + lastDayLagos(until) + "." });
  if (now < from) return Object.assign(base, { status: "not_yet", message: "This code can only be used from " + whenLagos(from) + "." });
  return Object.assign(base, { status: "valid", message: forever ? "Code accepted." : "Code accepted. It can be used until " + lastDayLagos(until) + "." });
}

// Joins a plan: takes the joining fee and, for cash/foodie plans joined mid-season, the catch-up for every instalment
// that fell due since 1 January (no penalty). All or nothing: if the wallet cannot cover it, nothing is created.
// An optional plan code (from any member's plan, including one shared by another member) can be given; it must be open
// (between its start and expiry) and unused, and is then marked as used by this member. Every new membership gets its own code.
// opts (used by joinMany): groupId, lead, size (group fields) · noCode (members of a group other than the lead get no code of their own)
//   · joinedCode (the plan code this membership was joined with; marked as used by joinMany)
function joinPlan(app, uid, planId, code, opts = {}) {
  let plan; try { plan = app.findRecordById("plans", String(planId || "")); } catch (_) { throw new BadRequestError("That plan does not exist."); }
  if (!plan.getBool("active")) throw new BadRequestError("That plan is not open for enrolment.");
  const pl = R.planObj(plan);
  const cs = String(code || "").trim() ? codeState(app, code) : null;
  if (cs && cs.status !== "valid") throw new BadRequestError(cs.message);
  const sub = new Record(app.findCollectionByNameOrId("subscriptions"));
  sub.set("user", uid); sub.set("plan", plan.id); sub.set("status", "active");
  if (cs) sub.set("joined_code", cs.code);
  if (opts.joinedCode) sub.set("joined_code", opts.joinedCode);
  if (opts.groupId) { sub.set("group_id", opts.groupId); sub.set("group_lead", !!opts.lead); sub.set("group_size", opts.lead ? opts.size : 0); }
  app.save(sub);                                                 // "created" is now the joined time
  const win = opts.noCode ? null : R.codeWindow(sub.getString("created"), plan.getInt("code_from_day"), plan.getInt("code_until_day"));
  if (win) { sub.set("code", newCode(app)); sub.set("code_from", ts(win.from)); sub.set("code_until", ts(win.until)); app.save(sub); }
  const s = { id: sub.id, created: sub.getString("created") };
  // joining = the joining fee + the first payment (due today), all or nothing
  const c = R.catchupCount(s, pl), catchup = c * pl.amount, first = R.isSeasonal(pl) ? 0 : pl.amount, total = FEES.join + catchup + first, bal = balanceOf(app, uid);
  if (bal < total) {
    throw new BadRequestError("Your wallet needs " + naira(total) + " to join this plan (joining fee " + naira(FEES.join) + (first ? " + first payment " + naira(first) : "") + (c ? " + catch-up " + naira(catchup) + " for " + c + " instalment" + (c === 1 ? "" : "s") + " since the season began" : "") + "). You have " + naira(bal) + ". Please deposit " + naira(total - bal) + ".");
  }
  post(app, uid, -FEES.join, "join", "Joining fee · " + pl.name, { plan: plan.id, subscription: sub.id });
  const fee = new Record(app.findCollectionByNameOrId("fees"));
  fee.set("user", uid); fee.set("type", "join"); fee.set("amount", FEES.join); fee.set("status", "confirmed"); fee.set("plan", plan.id); fee.set("subscription", sub.id); fee.set("note", "Wallet");
  app.save(fee);
  if (c) {
    const S = R.sched(s, pl), upTo = dayLagos(S.due(c - 1));
    const p = new Record(app.findCollectionByNameOrId("payments"));
    p.set("user", uid); p.set("subscription", sub.id); p.set("amount", catchup); p.set("status", "confirmed"); p.set("penalty", 0);
    p.set("installments", c); p.set("late_count", 0); p.set("note", "Catch-up · " + c + " instalment" + (c === 1 ? "" : "s") + " up to " + upTo);
    app.save(p);
    post(app, uid, -catchup, "catchup", "Catch-up · " + pl.name + " (" + c + " instalment" + (c === 1 ? "" : "s") + ")", { plan: plan.id, subscription: sub.id });
  }
  sub.set("paid_count", c); sub.set("next_collect", nextCollect(s, pl, c));
  app.save(sub);
  if (cs) {                                                      // mark the code as used (the owner and the admin see who used it and when)
    const owner = app.findRecordById("subscriptions", cs.rec.id), me = app.findRecordById("users", uid);
    if (owner.getString("code_used_at") || owner.getString("code_admin")) throw new BadRequestError("This code can no longer be used.");
    owner.set("code_used_by", uid); owner.set("code_used_name", me.getString("name") || me.getString("email"));
    owner.set("code_used_at", ts(new Date())); owner.set("code_used_sub", sub.id);
    app.save(owner);
  }
  if (!opts.noCollect) collect(app, uid);                        // today's instalment, if the wallet still has enough
  return { subscription: sub.id, catchup, instalments: c };
}

// ---- joining the same plan several times at once ----
// A member can join the same plan as many times as they like, up to MAX_SLOTS (50) at a time in one go. There is no overall limit.
// Each one is a separate membership with its own joining fee, payments, payout and plan code. A plan code entered when
// joining is used once, on the first of them. All or nothing: if the wallet cannot cover every one, none is created.
// Bulk code reuse: "codes" is a list of plan codes (e.g. a member's own codes from earlier plans, or ones shared with them).
// Each new membership uses one code, in order; joining fewer times than the number of codes is raised to that number.
const MAX_SLOTS = 50;   // the most memberships (and plan codes) in ONE join; no limit on how many a member holds
// A member who joins a plan cannot join another until 4 days later (Lagos calendar days): joined on 2 Dec → can join again from 6 Dec, 00:00.
// Joining several plans in one go counts as one join. Plans added by the admin ("existing plans") do not count.
const JOIN_GAP_DAYS = 4;
function joinGap(app, uid, now = new Date()) {
  let last; try { last = app.findRecordsByFilter("subscriptions", "user = {:u} && imported != true", "-created", 1, 0, { u: uid })[0]; } catch (_) { }
  if (!last) return null;
  const t = new Date(String(last.getString("created")).replace(" ", "T")), l = new Date(t.getTime() + 36e5);     // Lagos = UTC+1
  const from = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + JOIN_GAP_DAYS) - 36e5);
  if (now >= from) return null;
  const day = d => { const x = new Date(d.getTime() + 36e5); return x.getUTCDate() + " " + MONTHS[x.getUTCMonth()] + " " + x.getUTCFullYear(); };
  return { joined: t, from, message: "You joined a plan on " + day(t) + ". A new plan can only be joined " + JOIN_GAP_DAYS + " days after your last joining, so you can join again from " + day(from) + "." };
}
function joinMany(app, uid, planId, code, qty, codes) {
  const gap = joinGap(app, uid); if (gap) throw new BadRequestError(gap.message);
  // plan codes: every plan has its own code and a code joins ONE plan; joining fewer times than the number of codes is raised to it
  const list = [];
  [code].concat(Array.isArray(codes) ? codes : []).forEach(c => { if (String(c || "").trim()) { const k = normCode(c); if (!list.includes(k)) list.push(k); } });
  if (list.length > MAX_SLOTS) throw new BadRequestError("You can use at most " + MAX_SLOTS + " codes at once.");
  const used = list.map(k => { const cs = codeState(app, k); if (cs.status !== "valid") throw new BadRequestError(k + ": " + cs.message); return cs; });
  let n = Math.floor(Number(qty || 1));
  if (n >= 1 && used.length > n) n = used.length;
  if (!(n >= 1 && n <= MAX_SLOTS)) throw new BadRequestError("You can join a plan 1 to " + MAX_SLOTS + " times at once.");
  let plan; try { plan = app.findRecordById("plans", String(planId || "")); } catch (_) { throw new BadRequestError("That plan does not exist."); }
  if (!plan.getBool("active")) throw new BadRequestError("That plan is not open for enrolment.");
  const pl = R.planObj(plan), s = { id: "", created: ts(new Date()) };
  const c = R.catchupCount(s, pl), first = R.isSeasonal(pl) ? 0 : pl.amount, each = FEES.join + c * pl.amount + first, total = each * n, bal = balanceOf(app, uid);
  if (bal < total) {
    throw new BadRequestError("Your wallet needs " + naira(total) + " to join this plan" + (n > 1 ? " " + n + " times (" + naira(each) + " each" : " (") + ": joining fee " + naira(FEES.join) + (first ? " + first payment " + naira(first) : "") + (c ? " + catch-up " + naira(c * pl.amount) : "") + "). You have " + naira(bal) + ". Please deposit " + naira(total - bal) + ".");
  }
  // plans joined together are shown as one group (one card); each still has its own plan code and payments
  const groupId = n > 1 ? $security.randomStringWithAlphabet(15, "abcdefghijklmnopqrstuvwxyz0123456789") : "";
  const subs = [];
  for (let i = 0; i < n; i++) subs.push(joinPlan(app, uid, plan.id, "", { noCollect: true, groupId, lead: i === 0, size: n, joinedCode: used[i] ? used[i].code : "" }).subscription);
  markCodesUsed(app, used, uid, subs);
  collect(app, uid);                                             // today's instalments, if the wallet still has enough
  return { subscription: subs[0], subscriptions: subs, count: n, codesUsed: used.length, group: groupId };
}

// Marks plan codes as used by this member (the owner and the admin see who used them, when, and the plans joined with them).
function markCodesUsed(app, used, uid, subs) {
  const me = app.findRecordById("users", uid);
  let k = 0;
  used.forEach(cs => {
    const owner = app.findRecordById("subscriptions", cs.rec.id);
    if (owner.getString("code_used_at") || owner.getString("code_admin")) throw new BadRequestError(cs.code + ": this code can no longer be used.");
    owner.set("code_used_by", uid); owner.set("code_used_name", me.getString("name") || me.getString("email"));
    owner.set("code_used_at", ts(new Date())); owner.set("code_used_sub", subs[k] || "");
    app.save(owner);
    k += cs.count;
  });
}

// All memberships of the group a membership belongs to (just itself when it is single).
function groupOf(app, rec) {
  const g = rec.getString("group_id");
  return g ? app.findRecordsByFilter("subscriptions", "group_id = {:g}", "created", 0, 0, { g }) : [rec];
}

// ---- plans brought over from manual records (admin) ----
// Adds a plan to a member as if they had joined it "days" days ago (0 = today), with "amountPaid" already paid (a whole number of
// contributions). No joining fee is taken and the wallet is not touched for what was paid before. From then on the plan runs exactly
// like any other: the next payments are collected from the wallet automatically. Payments that are already due but not covered by
// amountPaid are collected at once if the wallet can pay them (late ones with the usual penalty).
// opts.chargePenalty: charge the late penalty on payments already overdue
// opts.code: { from: "YYYY-MM-DD", until: "YYYY-MM-DD" } gives the plan a code usable from the start of "from" to the end of "until"
//            (Lagos calendar), chosen by the admin; "none" gives no code; left out = the plan's usual code days counted from the start
function codeDatesFromAdmin(c) {
  const p = s => { const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) - 36e5 : NaN; };
  const from = p(c.from), until = p(c.until);
  if (isNaN(from) || isNaN(until)) throw new BadRequestError("Choose the day the plan code opens and the day it expires.");
  if (until < from) throw new BadRequestError("The plan code must expire on or after the day it opens.");
  if (until + 864e5 <= Date.now()) throw new BadRequestError("The plan code's last day is already past; choose a later day.");
  return { from: new Date(from), until: new Date(until + 864e5) };   // until = the first moment after the last day
}
function importPlan(app, uid, planId, days, amountPaid, note, opts = {}) {
  let plan; try { plan = app.findRecordById("plans", String(planId || "")); } catch (_) { throw new BadRequestError("That plan does not exist."); }
  try { app.findRecordById("users", String(uid || "")); } catch (_) { throw new BadRequestError("Member not found."); }
  const pl = R.planObj(plan);
  days = Math.floor(Number(days));
  if (!(days >= 0 && days <= 3650)) throw new BadRequestError("Enter how many days the plan has been running (0 if it starts today).");
  const paid = Math.round(Number(amountPaid || 0));
  if (paid < 0 || paid % Math.round(pl.amount)) throw new BadRequestError("Amount paid must be a multiple of the contribution, " + naira(pl.amount) + ".");
  const k = paid / Math.round(pl.amount);
  // the joining moment: 08:00 Lagos time, "days" days ago
  const L = new Date(Date.now() + 36e5), start = new Date(Date.UTC(L.getUTCFullYear(), L.getUTCMonth(), L.getUTCDate() - days, 8) - 36e5);
  const n = R.sched({ id: "", created: ts(start) }, pl).n;
  if (k > n) throw new BadRequestError("This plan has only " + n + " payments (" + naira(n * pl.amount) + " in total).");

  const sub = new Record(app.findCollectionByNameOrId("subscriptions"));
  sub.set("user", uid); sub.set("plan", plan.id); sub.set("status", "active"); sub.set("imported", true);
  sub.set("import_note", String(note || "").trim().slice(0, 300) || "Brought over from manual records");
  if (!opts.chargePenalty) sub.set("no_penalty_before", ts(new Date()));   // payments overdue at this moment are collected without the penalty
  if (opts.groupId) { sub.set("group_id", opts.groupId); sub.set("group_lead", !!opts.lead); sub.set("group_size", opts.lead ? opts.size : 0); }
  if (opts.joinedCode) sub.set("joined_code", opts.joinedCode);
  app.save(sub);
  // "created" is filled in automatically on save; move it back to the real joining day
  app.db().newQuery("UPDATE {{subscriptions}} SET [[created]] = {:c} WHERE [[id]] = {:id}").bind({ c: ts(start), id: sub.id }).execute();
  const rec = app.findRecordById("subscriptions", sub.id), s = { id: rec.id, created: rec.getString("created"), no_penalty_before: rec.getString("no_penalty_before") };
  const win = opts.code === "none" || opts.noCode ? null : opts.code ? codeDatesFromAdmin(opts.code) : R.codeWindow(s.created, plan.getInt("code_from_day"), plan.getInt("code_until_day"));
  if (win) { rec.set("code", newCode(app)); rec.set("code_from", ts(win.from)); rec.set("code_until", ts(win.until)); }
  if (k > 0) {
    // opts.chargePaid: the amount already paid is taken from the wallet (it then counts like a website payment and cannot be
    // removed by Edit); otherwise it is only recorded (money received outside the website)
    const p = new Record(app.findCollectionByNameOrId("payments"));
    p.set("user", uid); p.set("subscription", rec.id); p.set("amount", paid); p.set("status", "confirmed"); p.set("penalty", 0);
    p.set("installments", k); p.set("late_count", 0);
    p.set("note", opts.chargePaid ? "Wallet · " + k + " payment" + (k === 1 ? "" : "s") + " added by admin" : "Brought over from manual records · " + k + " payment" + (k === 1 ? "" : "s"));
    app.save(p);
    if (opts.chargePaid) post(app, uid, -paid, "contribution", pl.name + " · " + k + " payment" + (k === 1 ? "" : "s") + " added by admin", { plan: plan.id, subscription: rec.id });
  }
  if (opts.chargeJoinFee) {                                       // the admin chose to take the joining fee from the wallet
    post(app, uid, -FEES.join, "join", "Joining fee · " + pl.name, { plan: plan.id, subscription: rec.id });
    const fee = new Record(app.findCollectionByNameOrId("fees"));
    fee.set("user", uid); fee.set("type", "join"); fee.set("amount", FEES.join); fee.set("status", "confirmed"); fee.set("plan", plan.id); fee.set("subscription", rec.id); fee.set("note", "Wallet (added by admin)");
    app.save(fee);
  }
  rec.set("paid_count", k); rec.set("next_collect", nextCollect(s, pl, k));
  app.save(rec);
  const before = R.stateFromPaid(s, pl, k, new Date());
  const took = opts.noCollect ? 0 : collect(app, uid);
  return { subscription: rec.id, paid: k, payments: n, dueNow: before.overdue, collected: took };
}

// Several at once: items = [{ plan, days, amount_paid, count (how many of that same plan, default 1), note }].
// All or nothing (run inside a transaction). Each row adds 1 to MAX_SLOTS memberships; there is no limit on how many a member holds.
function importMany(app, uid, items, note, chargePenalty, code, chargeJoinFee, chargePaid) {
  if (!Array.isArray(items) || !items.length) throw new BadRequestError("Add at least one plan.");
  const total = items.reduce((a, it) => a + Math.max(0, Math.floor(Number(it.count || 1))), 0);
  if (total < 1) throw new BadRequestError("Add at least one plan.");
  if (total > 500) throw new BadRequestError("Add at most 500 memberships at once.");
  const perPlan = {};
  items.forEach((it, i) => {
    const c = Math.floor(Number(it.count || 1));
    if (!(c >= 1 && c <= MAX_SLOTS)) throw new BadRequestError("Row " + (i + 1) + ": how many times must be 1 to " + MAX_SLOTS + ".");
    perPlan[it.plan] = (perPlan[it.plan] || 0) + c;
  });
  Object.keys(perPlan).forEach(pid => {
    let plan; try { plan = app.findRecordById("plans", String(pid || "")); } catch (_) { throw new BadRequestError("One of the plans does not exist."); }
  });
  // each row is one group (one card); every plan in it gets its own plan code
  // it.use_codes (or it.use_code): plan codes the member joined with, one per plan of the row; How many times is raised to match
  const codesUsed = [];
  items.forEach((it, i) => {
    const raw = [].concat(Array.isArray(it.use_codes) ? it.use_codes : it.use_codes ? [it.use_codes] : [], it.use_code ? [it.use_code] : []);
    const list = []; raw.forEach(x => String(x || "").split(/[\s,;]+/).forEach(y => { if (y.trim()) { const k = normCode(y); if (!list.includes(k)) list.push(k); } }));
    it._cs = list.map(k => {
      const cs = codeState(app, k);
      if (cs.status !== "valid") throw new BadRequestError("Row " + (i + 1) + ": " + cs.code + ": " + cs.message);
      if (codesUsed.some(x => x.code === cs.code)) throw new BadRequestError("Row " + (i + 1) + ": code " + cs.code + " is used twice.");
      codesUsed.push(cs); return cs;
    });
    const c = Math.max(Math.floor(Number(it.count || 1)), it._cs.length);
    if (c > MAX_SLOTS) throw new BadRequestError("Row " + (i + 1) + ": at most " + MAX_SLOTS + " plans (and codes) per row.");
    it.count = c;
    it._group = c > 1 ? $security.randomStringWithAlphabet(15, "abcdefghijklmnopqrstuvwxyz0123456789") : "";
  });
  const all = items.reduce((a, it) => a + it.count, 0);          // after raising rows to their number of codes
  if (all > 500) throw new BadRequestError("Add at most 500 memberships at once.");
  if (chargeJoinFee || chargePaid) {                              // all or nothing: the wallet must cover everything taken from it
    const fees = chargeJoinFee ? FEES.join * all : 0;
    const paidAll = chargePaid ? items.reduce((a, it) => a + Math.round(Number(it.amount_paid || 0)) * Math.floor(Number(it.count || 1)), 0) : 0;
    const need = fees + paidAll, bal = balanceOf(app, uid);
    if (bal < need) throw new BadRequestError("The member's wallet needs " + naira(need) + " (" + [paidAll ? naira(paidAll) + " already paid" : "", fees ? naira(fees) + " joining fees" : ""].filter(Boolean).join(" + ") + ") but has " + naira(bal) + ". Credit " + naira(need - bal) + " first, or untick what should not come from the wallet.");
  }
  const out = { added: 0, paid: 0, subscriptions: [] };
  items.forEach((it, i) => {
    for (let k = 0; k < Math.floor(Number(it.count || 1)); k++) {
      let r;
      try { r = importPlan(app, uid, it.plan, it.days, it.amount_paid, it.note || note, { noCollect: true, chargePenalty: !!chargePenalty, chargeJoinFee: !!chargeJoinFee, chargePaid: !!chargePaid, code, groupId: it._group, lead: k === 0, size: Math.floor(Number(it.count || 1)), joinedCode: it._cs[k] ? it._cs[k].code : "" }); }
      catch (err) { const m = String((err && err.message) || err).replace(/^[\s\S]*?BadRequestError:\s*/, ""); throw new BadRequestError("Row " + (i + 1) + ": " + m); }
      out.added++; out.paid += r.paid; out.subscriptions.push(r.subscription);
      (it._subs = it._subs || []).push(r.subscription);
    }
    if (it._cs.length) markCodesUsed(app, it._cs, uid, it._subs);
  });
  out.collected = collect(app, uid);                              // payments already due, if the wallet can pay them
  return out;
}

// ---- admin: edit a running plan ----
// changes = { days (how long it has been running), amount_paid, charge_penalty, note }; any of them may be left out.
// Payments made through the website wallet stay as they are: amount_paid can only be raised or lowered in what was recorded by hand
// (plans brought over, or earlier admin edits). Afterwards the schedule is worked out again and anything due is collected.
const MANUAL = /^(Brought over|Adjusted by admin)/;
// Also: plan (switch to another plan; only when nothing was paid through the website), code_from / code_until ("YYYY-MM-DD",
// sets the plan code's dates; a past first day = already open), give_code (a plan without a code gets one), clearance_paid
// (mark the clearance fee paid / not paid, nothing is charged), status (active | completed | cancelled).
// Schedule changes (start, amount paid, plan, penalty) need a running plan without a payout request; the rest always works.
const has = v => v !== undefined && v !== null && v !== "";
const NO_PENALTY_EVER = "2999-12-31 00:00:00.000Z";               // "no late penalty on this plan" (see penalty_mode)
function editPlan(app, sid, changes) {
  let rec; try { rec = app.findRecordById("subscriptions", String(sid || "")); } catch (_) { throw new BadRequestError("Plan not found."); }
  const uid = rec.getString("user");
  // 0) things that never touch the schedule: status, plan code dates, clearance, note
  if (has(changes.status)) {
    if (!["active", "completed", "cancelled"].includes(String(changes.status))) throw new BadRequestError("Unknown status.");
    rec.set("status", String(changes.status));
  }
  if (has(changes.code_from) || has(changes.code_until) || changes.give_code) {
    if (rec.getString("code_used_at")) throw new BadRequestError("This plan code was already used by " + (rec.getString("code_used_name") || "a member") + ", so its dates cannot be changed.");
    const cur = rec.getString("code") ? { from: R.parseTs(rec.getString("code_from")), until: R.parseTs(rec.getString("code_until")) } : null;
    const day = d => { const L = new Date(d.getTime() + 36e5); return L.toISOString().slice(0, 10); };
    const win = codeDatesFromAdmin({ from: has(changes.code_from) ? changes.code_from : cur ? day(cur.from) : "", until: has(changes.code_until) ? changes.code_until : cur ? day(new Date(cur.until.getTime() - 1)) : "" });
    if (!rec.getString("code")) rec.set("code", newCode(app));
    rec.set("code_from", ts(win.from)); rec.set("code_until", ts(win.until));
    if (rec.getString("code_admin") === "expired") { rec.set("code_admin", ""); rec.set("code_admin_at", ""); }   // new dates replace "expired"
  }
  if (changes.clearance_paid !== undefined && changes.clearance_paid !== null) {
    if (changes.clearance_paid && !rec.getString("clearance_paid_at")) rec.set("clearance_paid_at", ts(new Date()));
    if (!changes.clearance_paid) rec.set("clearance_paid_at", "");
  }
  if (has(changes.note) || changes.note === "") rec.set("import_note", String(changes.note || "").trim().slice(0, 300));
  // late penalty on this plan: "normal" (usual rules), "waive" (not on what is overdue now; later late payments as usual),
  // "none" (never on this plan: no_penalty_before far in the future, so every deadline falls before it)
  if (has(changes.penalty_mode)) {
    const m = String(changes.penalty_mode);
    if (!["normal", "waive", "none"].includes(m)) throw new BadRequestError("Unknown penalty choice.");
    rec.set("no_penalty_before", m === "normal" ? "" : m === "none" ? NO_PENALTY_EVER : ts(new Date()));
  }
  app.save(rec);
  const sched = has(changes.days) || has(changes.amount_paid) || has(changes.plan) || (changes.charge_penalty !== undefined && changes.charge_penalty !== null);
  if (!sched || rec.getString("status") !== "active") {
    const after = app.findRecordById("subscriptions", rec.id);
    return { subscription: rec.id, paid: after.getInt("paid_count"), payments: 0, collected: rec.getString("status") === "active" ? collect(app, uid) : 0 };
  }
  if (app.findRecordsByFilter("payouts", "subscription = {:s} && status != 'rejected'", "", 1, 0, { s: rec.id }).length) throw new BadRequestError("This plan already has a payout request, so its start date, payments and plan cannot be changed.");
  // switch to another plan (all payments so far were recorded by hand)
  if (has(changes.plan) && String(changes.plan) !== rec.getString("plan")) {
    let np; try { np = app.findRecordById("plans", String(changes.plan)); } catch (_) { throw new BadRequestError("That plan does not exist."); }
    const sitePays = app.findRecordsByFilter("payments", "subscription = {:s} && status != 'rejected'", "", 0, 0, { s: rec.id }).filter(p => !MANUAL.test(p.getString("note")));
    const old = app.findRecordById("plans", rec.getString("plan"));
    const same = Math.round(old.getFloat("amount")) === Math.round(np.getFloat("amount")) && old.getString("frequency") === np.getString("frequency");
    if (sitePays.length && !same) throw new BadRequestError("Payments were made through the website on this plan, so it can only be switched to a plan with the same contribution (" + naira(old.getFloat("amount")) + " " + old.getString("frequency") + "). Otherwise delete it and add the right plan instead.");
    if (!has(changes.amount_paid)) throw new BadRequestError("Enter the amount paid for the new plan.");
    rec.set("plan", np.id); app.save(rec);
    const nA = Math.round(np.getFloat("amount"));          // payments recorded by hand are re-priced at the new contribution
    app.findRecordsByFilter("payments", "subscription = {:s} && status != 'rejected'", "", 0, 0, { s: rec.id }).forEach(p => {
      if (MANUAL.test(p.getString("note"))) { p.set("amount", (p.getInt("installments") || 1) * nA); p.set("penalty", 0); app.save(p); }
    });
    app.findRecordsByFilter("wallet_txs", "subscription = {:s}", "", 0, 0, { s: rec.id }).forEach(t => { t.set("plan", np.id); app.save(t); });
    app.findRecordsByFilter("fees", "subscription = {:s}", "", 0, 0, { s: rec.id }).forEach(f => { f.set("plan", np.id); app.save(f); });
  }
  const plan = app.findRecordById("plans", rec.getString("plan")), pl = R.planObj(plan), A = Math.round(pl.amount);
  // 1) start date
  if (changes.days !== undefined && changes.days !== null && changes.days !== "") {
    const days = Math.floor(Number(changes.days));
    if (!(days >= 0 && days <= 3650)) throw new BadRequestError("Enter how many days the plan has been running (0 = today).");
    const L = new Date(Date.now() + 36e5), start = new Date(Date.UTC(L.getUTCFullYear(), L.getUTCMonth(), L.getUTCDate() - days, 8) - 36e5);
    app.db().newQuery("UPDATE {{subscriptions}} SET [[created]] = {:c} WHERE [[id]] = {:id}").bind({ c: ts(start), id: rec.id }).execute();
    rec = app.findRecordById("subscriptions", rec.id);
    // an unused plan code on the plan's usual days moves with the plan, unless the admin set its dates in this edit
    if (!has(changes.code_from) && !has(changes.code_until) && changes.move_code && rec.getString("code") && !rec.getString("code_used_at") && !rec.getString("code_admin")) {
      const win = R.codeWindow(rec.getString("created"), plan.getInt("code_from_day"), plan.getInt("code_until_day"));
      if (win) { rec.set("code_from", ts(win.from)); rec.set("code_until", ts(win.until)); }
    }
  }
  const s = { id: rec.id, created: rec.getString("created") }, n = R.sched(s, pl).n;
  // 2) amount paid
  if (changes.amount_paid !== undefined && changes.amount_paid !== null && changes.amount_paid !== "") {
    const paid = Math.round(Number(changes.amount_paid));
    if (!(paid >= 0) || paid % A) throw new BadRequestError("Amount paid must be a multiple of the contribution, " + naira(A) + ".");
    const k = paid / A;
    const pays = app.findRecordsByFilter("payments", "subscription = {:s} && status != 'rejected'", "created", 0, 0, { s: rec.id });
    const manual = pays.filter(p => MANUAL.test(p.getString("note")));
    const site = pays.filter(p => !MANUAL.test(p.getString("note"))).reduce((a, p) => a + (p.getInt("installments") || 1), 0);
    if (k < site) throw new BadRequestError(site + " payment" + (site === 1 ? " was" : "s were") + " made through the website (" + naira(site * A) + "); the amount paid cannot be less than that.");
    if (k > n) throw new BadRequestError("This plan has only " + n + " payments (" + naira(n * A) + " in total).");
    const cur = manual.reduce((a, p) => a + (p.getInt("installments") || 1), 0);
    if (changes.charge_difference && k > site + cur) {             // raise taken from the wallet: a new payment, the rest stays as it is
      const extra = k - site - cur, amt = extra * A;
      if (balanceOf(app, uid) < amt) throw new BadRequestError("The member's wallet needs " + naira(amt) + " for the extra " + extra + " payment" + (extra === 1 ? "" : "s") + " but has " + naira(balanceOf(app, uid)) + ". Credit it first, or untick \"Take the extra from the wallet\".");
      const p = new Record(app.findCollectionByNameOrId("payments"));
      p.set("user", uid); p.set("subscription", rec.id); p.set("amount", amt); p.set("status", "confirmed"); p.set("penalty", 0);
      p.set("installments", extra); p.set("late_count", 0); p.set("note", "Wallet · " + extra + " payment" + (extra === 1 ? "" : "s") + " added by admin");
      app.save(p);
      post(app, uid, -amt, "contribution", pl.name + " · " + extra + " payment" + (extra === 1 ? "" : "s") + " added by admin", { plan: plan.id, subscription: rec.id });
    } else if (k - site !== cur) {
      manual.forEach(p => app.delete(p));                       // never touched the wallet: replaced by one record with the new amount
      if (k - site > 0) {
        const p = new Record(app.findCollectionByNameOrId("payments"));
        p.set("user", uid); p.set("subscription", rec.id); p.set("amount", (k - site) * A); p.set("status", "confirmed"); p.set("penalty", 0);
        p.set("installments", k - site); p.set("late_count", 0); p.set("note", "Adjusted by admin · " + (k - site) + " payment" + (k - site === 1 ? "" : "s") + " recorded by hand");
        app.save(p);
      }
    }
  }
  // 3) penalty on what is overdue right now, and the note
  if (changes.charge_penalty !== undefined && changes.charge_penalty !== null) rec.set("no_penalty_before", changes.charge_penalty ? "" : ts(new Date()));
  app.save(rec);
  syncSub(app, rec.id);                                           // paid_count and next_collect from the payment history
  const took = collect(app, uid);
  const after = app.findRecordById("subscriptions", rec.id);
  return { subscription: rec.id, paid: after.getInt("paid_count"), payments: n, collected: took };
}

// A group is edited / completed / cancelled as a whole.
function editGroup(app, sid, changes) {
  let rec; try { rec = app.findRecordById("subscriptions", String(sid || "")); } catch (_) { throw new BadRequestError("Plan not found."); }
  let out = null, collected = 0;
  groupOf(app, rec).forEach(m => { const r = editPlan(app, m.id, changes); collected += r.collected; out = out || r; });
  return Object.assign(out, { collected, group_size: groupOf(app, rec).length });
}
function setGroupStatus(app, sid, status) {
  if (!["active", "completed", "cancelled"].includes(status)) throw new BadRequestError("Unknown status.");
  let rec; try { rec = app.findRecordById("subscriptions", String(sid || "")); } catch (_) { throw new BadRequestError("Plan not found."); }
  const list = groupOf(app, rec), before = list.map(m => ({ id: m.id, status: m.getString("status") }));
  list.forEach(m => { m.set("status", status); app.save(m); });
  return { updated: list.length, before };
}

// ---- admin: wipe a member's activity (used by "Reset account" and "Delete permanently") ----
// Deletes every plan (and its plan code), payment, payout, fee, wallet history line and deposit (with its receipt file) of a member,
// inside the caller's transaction. Other members who used one of their plan codes keep their plans ("used by Deleted member").
// Returns how many records of each kind were deleted.
// ---- admin: delete plans and everything linked to them ----
// target = { plans: [plan ids] (a plan type: every member's membership of it is deleted too, then the plan itself),
//            subscriptions: [subscription ids] (a member's plan; a plan in a group takes its whole group with it) }
// Deletes the memberships, their payments, payout requests, fees and wallet history. Plan codes that these memberships
// used stay "used" on the other plan. refund: money the members paid into them (net of what came back to the wallet)
// is credited back to their wallets as one "Refund" entry each; memberships already paid out are never refunded.
// dry: count only, change nothing.
function deletePlans(app, target, refund, dry) {
  const planIds = [...new Set((target.plans || []).map(String).filter(Boolean))];
  const subIds = new Set();
  planIds.forEach(pid => { try { app.findRecordById("plans", pid); } catch (_) { throw new BadRequestError("Plan not found."); } });
  const seed = [];
  planIds.forEach(pid => app.findRecordsByFilter("subscriptions", "plan = {:p}", "", 0, 0, { p: pid }).forEach(r => seed.push(r)));
  (target.subscriptions || []).map(String).filter(Boolean).forEach(sid => {
    let r; try { r = app.findRecordById("subscriptions", sid); } catch (_) { throw new BadRequestError("Plan not found."); }
    seed.push(r);
  });
  const groups = new Set();
  seed.forEach(r => { subIds.add(r.id); if (r.getString("group_id")) groups.add(r.getString("group_id")); });
  groups.forEach(g => app.findRecordsByFilter("subscriptions", "group_id = {:g}", "", 0, 0, { g }).forEach(r => subIds.add(r.id)));
  if (!subIds.size && !planIds.length) throw new BadRequestError("Nothing to delete.");
  const subs = [...subIds].map(id => app.findRecordById("subscriptions", id));
  const by = (c, field, ids) => { const out = new Map(); ids.forEach(id => app.findRecordsByFilter(c, field + " = {:x}", "", 0, 0, { x: id }).forEach(r => out.set(r.id, r))); return out; };
  const payments = by("payments", "subscription", subIds), payouts = by("payouts", "subscription", subIds);
  const fees = by("fees", "subscription", subIds), txs = by("wallet_txs", "subscription", subIds);
  by("fees", "plan", planIds).forEach((r, k) => fees.set(k, r));
  by("wallet_txs", "plan", planIds).forEach((r, k) => txs.set(k, r));
  const paidOut = new Set([...payouts.values()].filter(p => p.getString("status") === "confirmed").map(p => p.getString("subscription")));
  // money per member: what these plans took from the wallet minus what came back to it
  const net = {};
  txs.forEach(t => {
    const sid = t.getString("subscription"); if (sid && paidOut.has(sid)) return;
    const u = t.getString("user"), a = t.getFloat("amount") * (t.getString("type") === "debit" ? 1 : -1);
    net[u] = (net[u] || 0) + a;
  });
  Object.keys(net).forEach(u => { net[u] = Math.round(net[u] * 100) / 100; if (net[u] <= 0) delete net[u]; });
  const members = new Set(subs.map(r => r.getString("user")));
  const out = {
    plans: planIds.length, subscriptions: subs.length, members: members.size, payments: payments.size, payouts: payouts.size,
    paid_out: paidOut.size, fees: fees.size, wallet_txs: txs.size,
    refundable: Object.values(net).reduce((a, b) => a + b, 0), refunded: 0,
  };
  if (dry) return out;
  // plan codes these memberships used elsewhere stay used; just drop the link to the deleted membership
  subIds.forEach(sid => app.findRecordsByFilter("subscriptions", "code_used_sub = {:s}", "", 0, 0, { s: sid }).forEach(r => {
    if (!subIds.has(r.id)) { r.set("code_used_sub", ""); app.save(r); }
  }));
  [payments, payouts, fees, txs].forEach(m => m.forEach(r => app.delete(r)));
  subs.forEach(r => app.delete(r));
  planIds.forEach(pid => app.delete(app.findRecordById("plans", pid)));
  if (refund) Object.keys(net).forEach(u => {
    try { app.findRecordById("users", u); } catch (_) { return; }
    post(app, u, net[u], "refund", "Refund · " + (planIds.length ? "plan removed by the foundation" : "plan deleted by the foundation"));
    out.refunded += net[u];
  });
  return out;
}

const MEMBER_DATA = ["payments", "payouts", "fees", "wallet_txs", "deposits", "subscriptions"];
function wipeMemberData(app, uid, usedByLabel) {
  app.findRecordsByFilter("subscriptions", "code_used_by = {:u} && user != {:u}", "", 0, 0, { u: uid }).forEach(r => {
    r.set("code_used_by", ""); r.set("code_used_name", usedByLabel || "Deleted member"); app.save(r);
  });
  const removed = {};
  MEMBER_DATA.forEach(c => {
    const list = app.findRecordsByFilter(c, "user = {:u}", "", 0, 0, { u: uid });
    list.forEach(r => app.delete(r));                             // deleting a deposit also deletes its receipt file
    removed[c] = list.length;
  });
  return removed;
}

// Runs fn inside a transaction. A BadRequestError thrown inside loses its message on the way out of the transaction, so it is re-thrown here
// with the same message (the member sees e.g. "Your wallet needs ₦149,000 ...").
function inTx(fn) {
  try { $app.runInTransaction(fn); }
  catch (err) {
    const raw = String((err && ((err.value && err.value.message) || err.message)) || err);
    throw new BadRequestError(raw.replace(/^[\s\S]*?BadRequestError:\s*/, ""));
  }
}

module.exports = { JOIN_GAP_DAYS, joinGap, codesNeverExpire, collectClearance, deletePlans, FEES, MAX_SLOTS, naira, post, credit, collect, joinPlan, joinMany, importPlan, importMany, editPlan, editGroup, setGroupStatus, groupOf, markCodesUsed, wipeMemberData, MEMBER_DATA, balanceOf, inTx, syncSub, ts, DONE, codeState, normCode };
