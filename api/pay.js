// /api/pay.js — SKINARIO marketplace payments (Razorpay Route), phase 2.
//
// One endpoint, many actions (Vercel Hobby allows only 12 functions, so everything is in this file):
//   POST {action:"me"}                      supplier: see online-payment account status
//   POST {action:"onboard", ...}            supplier: create a Razorpay linked account (bank details)
//   POST {action:"create", orderId}         doctor : start an online payment for one order
//   POST {action:"verify", razorpay_*}      doctor : confirm payment after checkout
//   POST (Razorpay webhook)                 Razorpay: payment.captured / order.paid (re-checked with Razorpay)
//   POST {action:"deliver", orderId}        supplier: mark a PAID order delivered (starts the 72h hold timer)
//   POST {action:"confirm", orderId}        doctor : "received OK" -> release supplier payout now
//   POST {action:"dispute", orderId, reason} doctor: report a problem -> payout stays held
//   POST {action:"refund", orderId}         admin any time / supplier before delivery / doctor while still "placed"
//   POST {action:"release", orderId}        admin : release payout (also resolves a dispute)
//   POST {action:"sweep"}                   admin or CRON_SECRET: release payouts whose hold timer is over
//
// Money flow: the doctor pays SKINARIO's Razorpay account. The order carries a "transfer" to the supplier's
// linked account with on_hold=true, so Razorpay keeps the money until we release it (delivered + 72h, or the
// doctor confirms, or admin releases). Platform fee is simply the part that is NOT transferred.
//
// Environment variables (Vercel):
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET    from Razorpay Dashboard → Account & Settings → API keys
//   FIREBASE_SERVICE_ACCOUNT                (already set for cron-daily)
//   CRON_SECRET                             (already set)
//   RAZORPAY_WEBHOOK_SECRET                 optional (extra signature check)
//   RELEASE_HOURS                           optional, default 72
import crypto from "crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

export const config = { maxDuration: 30 };

const ADMIN_EMAILS = ["drjpatil@gmail.com", "absoluteinstituteedu@gmail.com"];
const BUSINESS_TYPES = ["individual", "proprietorship", "partnership", "private_limited", "public_limited", "llp", "trust", "society", "ngo"];

function getDb() {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  return getFirestore();
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

async function rz(method, path, body, headers = {}) {
  const id = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
  if (!id || !secret) throw new HttpError(500, "Online payments are not configured yet (Razorpay keys missing).");
  const r = await fetch("https://api.razorpay.com" + path, {
    method,
    headers: { Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"), "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = j?.error?.description || j?.error?.reason || "Razorpay error " + r.status;
    const f = j?.error?.field ? " (" + j.error.field + ")" : "";
    console.error("Razorpay", method, path, r.status, JSON.stringify(j).slice(0, 500));
    throw new HttpError(502, d + f);
  }
  return j;
}

const paise = (rupees) => Math.round(Number(rupees) * 100);
const rupees = (p) => Math.round(p) / 100;
const now = () => Date.now();
const releaseMs = () => (Number(process.env.RELEASE_HOURS) > 0 ? Number(process.env.RELEASE_HOURS) : 72) * 3600 * 1000;

async function notify(db, toUid, text, order, fromName = "SKINARIO") {
  if (!toUid) return;
  try {
    await db.collection("notifications").add({
      toUid, fromUid: "skinario", fromName, fromIni: "S", fromPhoto: "", type: "order", text,
      linkType: "order", linkId: order.id, linkLabel: order.orderNo || "", read: false, createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) { console.error("notify failed", e.message); }
}

async function getOrder(db, id) {
  if (!id || typeof id !== "string") throw bad("Missing order");
  const s = await db.collection("shopOrders").doc(id).get();
  if (!s.exists) throw new HttpError(404, "Order not found");
  return { id: s.id, ...s.data() };
}
const patch = (db, id, data) => db.collection("shopOrders").doc(id).set({ ...data, updatedAt: FieldValue.serverTimestamp() }, { merge: true });

// ── supplier onboarding ──────────────────────────────────────────────────
async function accountOf(db, vendorId) {
  const s = await db.collection("vendorPayAccounts").doc(vendorId).get();
  return s.exists ? s.data() : null;
}

async function actMe(db, uid) {
  const a = await accountOf(db, uid);
  if (!a) return { connected: false };
  let live = a.status || "created";
  try { live = (await rz("GET", "/v2/accounts/" + a.accountId)).status || live; } catch (e) { /* keep stored */ }
  if (live !== a.status) await db.collection("vendorPayAccounts").doc(uid).set({ status: live }, { merge: true });
  return { connected: true, status: live, legalName: a.legalName, bankLast4: a.bankLast4, ifsc: a.ifsc };
}

async function actOnboard(db, uid, decoded, b) {
  const u = (await db.collection("users").doc(uid).get()).data() || {};
  const isAdmin = ADMIN_EMAILS.includes(decoded.email);
  if (!isAdmin && !["vendor", "brand"].includes(String(u.accountType || "").toLowerCase())) throw new HttpError(403, "Only supplier accounts can receive online payments.");
  if (await accountOf(db, uid)) throw bad("Online payments are already set up for this account. To change bank details, contact SKINARIO support.");
  const legalName = String(b.legalName || "").trim();
  const businessType = String(b.businessType || "");
  const pan = String(b.pan || "").trim().toUpperCase();
  const gst = String(b.gst || "").trim().toUpperCase();
  const email = String(b.email || decoded.email || "").trim();
  const phone = String(b.phone || "").replace(/\D/g, "").slice(-10);
  const acct = String(b.accountNumber || "").replace(/\s/g, "");
  const ifsc = String(b.ifsc || "").trim().toUpperCase();
  const bene = String(b.beneficiaryName || "").trim();
  if (legalName.length < 3) throw bad("Enter the legal business name (as on PAN).");
  if (!BUSINESS_TYPES.includes(businessType)) throw bad("Choose a business type.");
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) throw bad("PAN looks wrong (format AAAAA9999A).");
  if (gst && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(gst)) throw bad("GSTIN looks wrong.");
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad("Enter a valid email.");
  if (phone.length !== 10) throw bad("Enter a 10-digit mobile number.");
  if (!/^[0-9]{6,18}$/.test(acct)) throw bad("Bank account number looks wrong.");
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw bad("IFSC looks wrong (e.g. HDFC0001234).");
  if (bene.length < 3) throw bad("Enter the account holder name as in the bank.");
  if (b.tnc !== true) throw bad("Please accept the payment terms.");

  const body = {
    type: "route", tnc_accepted: true, reference_id: "skv_" + uid,
    legal_business_name: legalName, business_type: businessType, email, phone: "+91" + phone,
    legal_info: gst ? { pan, gst } : { pan },
    notes: { skinarioUid: uid },
    settlement_accounts: [{ method: "bank_account", bank_account: { account_number: acct, beneficiary_name: bene, code_type: "ifsc", code: ifsc, currency: "INR", is_default: true } }],
  };
  const r = await rz("POST", "/v2/accounts", body, { "Idempotency-Key": "skinario-onboard-" + uid });
  await db.collection("vendorPayAccounts").doc(uid).set({
    accountId: r.id, status: r.status || "created", legalName, businessType, bankLast4: acct.slice(-4), ifsc, createdAt: FieldValue.serverTimestamp(),
  });
  await db.collection("users").doc(uid).set({ payOnline: true }, { merge: true });
  return { connected: true, status: r.status || "created", note: "Bank verification takes about 10–15 minutes." };
}

// ── pricing: never trust the browser, recompute from the product records ─
async function recompute(db, order) {
  const items = Array.isArray(order.items) ? order.items : [];
  if (!items.length) throw bad("Order has no items");
  const refs = items.map((it) => db.collection("products").doc(String(it.pid || "_")));
  const snaps = await db.getAll(...refs);
  let subP = 0, gstP = 0; const fixed = [];
  snaps.forEach((s, i) => {
    const it = items[i], p = s.exists ? s.data() : null;
    const qty = Math.floor(Number(it.qty));
    if (!p || p.vendorId !== order.vendorId || !p.shopOn || p.shopStatus !== "approved" || p.active === false || p.shopStock === "out")
      throw new HttpError(409, (it.name || "A product") + " is no longer available. Please place the order again.");
    if (!(qty >= 1 && qty <= 999)) throw bad("Bad quantity");
    const price = Number(p.shopPrice), gst = Number(p.shopGst) || 0;
    if (!(price > 0)) throw new HttpError(409, (it.name || "A product") + " has no price now.");
    const line = Math.round(price * 100) * qty;
    subP += line; gstP += Math.round((line * gst) / 100);
    fixed.push({ ...it, qty, price, gst, name: p.name || it.name });
  });
  const st = (await db.collection("platformSettings").doc("marketplace").get()).data() || {};
  const vf = st.vendorFee && st.vendorFee[order.vendorId];
  const pct = Math.min(100, Math.max(0, Number(vf === undefined || vf === null || vf === "" ? st.feePct : vf) || 0));
  const onlinePct = Math.min(20, Math.max(0, Number(st.onlinePct) || 0));
  const totalP = subP + gstP;
  const feeP = Math.round((subP * pct) / 100);
  const onlineP = Math.round((totalP * onlinePct) / 100);
  const vendorP = totalP - feeP - onlineP;
  if (vendorP < 100) throw bad("Order amount is too small for online payment");
  return {
    items: fixed, subtotal: rupees(subP), gstAmt: rupees(gstP), total: rupees(totalP),
    feePct: pct, feeAmt: rupees(feeP), onlinePct, onlineFeeAmt: rupees(onlineP), vendorNet: rupees(vendorP),
    _totalP: totalP, _vendorP: vendorP,
  };
}

// ── doctor: start payment ────────────────────────────────────────────────
async function actCreate(db, uid, b) {
  const o = await getOrder(db, b.orderId);
  if (o.buyerUid !== uid) throw new HttpError(403, "This is not your order");
  if (o.payStatus === "paid") throw bad("This order is already paid");
  if (o.status !== "placed" && o.status !== "confirmed") throw bad("This order can no longer be paid");
  const acc = await accountOf(db, o.vendorId);
  if (!acc) throw bad("This supplier has not enabled online payment yet. Please pay them directly.");
  const calc = await recompute(db, o);
  const { _totalP, _vendorP, ...save } = calc;
  const order = await rz("POST", "/v1/orders", {
    amount: _totalP, currency: "INR", receipt: String(o.orderNo || o.id).slice(0, 40),
    notes: { shopOrderId: o.id, orderNo: o.orderNo || "" },
    transfers: [{ account: acc.accountId, amount: _vendorP, currency: "INR", notes: { shopOrderId: o.id, orderNo: o.orderNo || "" }, linked_account_notes: ["orderNo"], on_hold: true }],
  });
  await patch(db, o.id, { ...save, payMode: "razorpay_route", rzOrderId: order.id, rzAmount: _totalP });
  return {
    keyId: process.env.RAZORPAY_KEY_ID, rzOrderId: order.id, amount: _totalP, orderNo: o.orderNo,
    prefill: { name: o.buyerName || "", email: o.buyerEmail || "", contact: o.buyerPhone || "" },
  };
}

// ── mark paid (always re-checked with Razorpay itself) ───────────────────
async function confirmPaid(db, o, paymentId) {
  if (o.payStatus === "paid" && o.settlement) return false;
  if (!o.rzOrderId) throw bad("No online payment started for this order");
  let p = await rz("GET", "/v1/payments/" + encodeURIComponent(paymentId));
  if (p.order_id !== o.rzOrderId || Number(p.amount) !== Number(o.rzAmount) || p.currency !== "INR") throw bad("Payment does not match this order");
  if (p.status === "authorized") p = await rz("POST", "/v1/payments/" + p.id + "/capture", { amount: p.amount, currency: "INR" });
  if (p.status !== "captured") throw bad("Payment is not completed (status: " + p.status + ")");
  await patch(db, o.id, { payStatus: "paid", payMode: "razorpay_route", settlement: "held", rzPaymentId: p.id, paidAt: now() });
  await notify(db, o.vendorId, "Order " + o.orderNo + " is PAID online (" + "₹" + o.total + "). Please confirm and ship it. Your payout is released after delivery.", o, o.buyerName || "Doctor");
  await notify(db, o.buyerUid, "Payment received for order " + o.orderNo + ". SKINARIO holds it safely until you receive the goods.", o);
  return true;
}

async function actVerify(db, uid, b) {
  const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = b;
  if (!oid || !pid || !sig) throw bad("Missing payment details");
  const expect = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "").update(oid + "|" + pid).digest("hex");
  const a = Buffer.from(expect), c = Buffer.from(String(sig));
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) throw bad("Payment signature check failed");
  const q = await db.collection("shopOrders").where("rzOrderId", "==", oid).limit(1).get();
  if (q.empty) throw new HttpError(404, "Order not found");
  const o = { id: q.docs[0].id, ...q.docs[0].data() };
  if (o.buyerUid !== uid) throw new HttpError(403, "This is not your order");
  await confirmPaid(db, o, pid);
  return { ok: true };
}

async function webhook(db, b) {
  const ev = b?.event;
  if (ev !== "payment.captured" && ev !== "order.paid" && ev !== "payment.authorized") return;
  const pay = b?.payload?.payment?.entity;
  if (!pay?.id || !pay?.order_id) return;
  const q = await db.collection("shopOrders").where("rzOrderId", "==", pay.order_id).limit(1).get();
  if (q.empty) return;
  await confirmPaid(db, { id: q.docs[0].id, ...q.docs[0].data() }, pay.id);
}

// ── delivery, release, dispute, refund ───────────────────────────────────
const isHeld = (o) => o.payMode === "razorpay_route" && o.payStatus === "paid" && o.settlement === "held";

async function actDeliver(db, uid, b) {
  const o = await getOrder(db, b.orderId);
  if (o.vendorId !== uid) throw new HttpError(403, "This is not your order");
  if (o.status !== "shipped") throw bad("Mark the order as shipped first");
  const t = now();
  await patch(db, o.id, { status: "delivered", deliveredAt: t, releaseAfter: t + releaseMs() });
  if (isHeld(o)) await notify(db, o.buyerUid, "Order " + o.orderNo + " was marked delivered. Tap “Received” to release the payment, or report a problem within " + Math.round(releaseMs() / 3600000) + " hours.", o, o.vendorName || "Supplier");
  else await notify(db, o.buyerUid, "Order " + o.orderNo + " was marked delivered", o, o.vendorName || "Supplier");
  return { ok: true };
}

async function releaseOrder(db, o) {
  if (!isHeld(o)) throw bad("Nothing to release for this order");
  const acc = await accountOf(db, o.vendorId);
  if (!acc) throw bad("Supplier account missing");
  const list = await rz("GET", "/v1/payments/" + o.rzPaymentId + "/transfers");
  const items = list.items || [];
  const t = items.find((x) => x.notes && x.notes.shopOrderId === o.id) || items.find((x) => x.recipient === acc.accountId);
  if (!t) throw new HttpError(502, "Razorpay has not created the transfer yet. Try again in a few minutes.");
  if (t.on_hold) await rz("PATCH", "/v1/transfers/" + t.id, { on_hold: false });
  await patch(db, o.id, { settlement: "released", releasedAt: now(), rzTransferId: t.id, disputed: false });
  await notify(db, o.vendorId, "Payout released for order " + o.orderNo + " (₹" + o.vendorNet + "). It reaches your bank in Razorpay's next settlement.", o);
}

async function actConfirm(db, uid, b) {
  const o = await getOrder(db, b.orderId);
  if (o.buyerUid !== uid) throw new HttpError(403, "This is not your order");
  if (o.status !== "delivered") throw bad("You can confirm once the supplier marks it delivered");
  if (o.disputed) throw bad("A problem is open on this order. SKINARIO will contact you.");
  await releaseOrder(db, o);
  return { ok: true };
}

async function actDispute(db, uid, b) {
  const o = await getOrder(db, b.orderId);
  if (o.buyerUid !== uid) throw new HttpError(403, "This is not your order");
  if (!isHeld(o) || (o.status !== "shipped" && o.status !== "delivered")) throw bad("A problem can be reported while the payment is on hold");
  const reason = String(b.reason || "").trim().slice(0, 500);
  if (reason.length < 5) throw bad("Please describe the problem");
  await patch(db, o.id, { disputed: true, disputeReason: reason, disputedAt: now() });
  await notify(db, o.vendorId, "The doctor reported a problem with order " + o.orderNo + ": " + reason + ". Payout is on hold; SKINARIO will contact you.", o, o.buyerName || "Doctor");
  return { ok: true };
}

async function refundOrder(db, o) {
  if (o.payMode !== "razorpay_route" || o.payStatus !== "paid" || !o.rzPaymentId) throw bad("This order has no online payment to refund");
  const r = await rz("POST", "/v1/payments/" + o.rzPaymentId + "/refund", { amount: o.rzAmount, speed: "normal", reverse_all: 1, notes: { shopOrderId: o.id, orderNo: o.orderNo || "" } });
  await patch(db, o.id, { status: "cancelled", payStatus: "refunded", settlement: "refunded", rzRefundId: r.id, refundedAt: now(), disputed: false });
  await notify(db, o.buyerUid, "Order " + o.orderNo + " cancelled. Your payment of ₹" + o.total + " is being refunded (5–7 working days).", o);
  await notify(db, o.vendorId, "Order " + o.orderNo + " was cancelled and refunded to the doctor.", o);
}

async function actRefund(db, uid, decoded, b) {
  const o = await getOrder(db, b.orderId);
  const admin = ADMIN_EMAILS.includes(decoded.email);
  if (!admin) {
    if (!isHeld(o)) throw new HttpError(403, "Only SKINARIO admin can refund this order now");
    const vendorOk = o.vendorId === uid && o.status !== "delivered";
    const buyerOk = o.buyerUid === uid && o.status === "placed";
    if (!vendorOk && !buyerOk) throw new HttpError(403, "You cannot cancel this order now");
  }
  await refundOrder(db, o);
  return { ok: true };
}

async function actRelease(db, b) {
  const o = await getOrder(db, b.orderId);
  await releaseOrder(db, o);
  return { ok: true };
}

export async function sweepRelease(db) {
  const q = await db.collection("shopOrders").where("settlement", "==", "held").get();
  let released = 0; const errors = [];
  for (const d of q.docs) {
    const o = { id: d.id, ...d.data() };
    if (o.status !== "delivered" || o.disputed || !(o.releaseAfter && o.releaseAfter <= now())) continue;
    try { await releaseOrder(db, o); released++; } catch (e) { errors.push(o.orderNo + ": " + e.message); }
  }
  return { released, held: q.size - released, errors };
}

// ── router ───────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let db;
  try {
    db = getDb();
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};

    // Razorpay webhook (no login; every claim is re-checked against Razorpay's own API)
    if (req.headers["x-razorpay-signature"] && b.event) {
      try { await webhook(db, b); } catch (e) { console.error("webhook", e.message); }
      return res.status(200).json({ ok: true });
    }

    const auth = String(req.headers.authorization || "");
    const bearer = auth.replace(/^Bearer\s+/i, "");
    if (b.action === "sweep" && process.env.CRON_SECRET && bearer === process.env.CRON_SECRET) return res.status(200).json(await sweepRelease(db));

    if (!bearer) throw new HttpError(401, "Please sign in");
    let decoded;
    try { decoded = await getAuth().verifyIdToken(bearer); } catch { throw new HttpError(401, "Please sign in again"); }
    const uid = decoded.uid;
    const admin = ADMIN_EMAILS.includes(decoded.email) && decoded.email_verified !== false;

    switch (b.action) {
      case "me": return res.status(200).json(await actMe(db, uid));
      case "onboard": return res.status(200).json(await actOnboard(db, uid, decoded, b));
      case "create": return res.status(200).json(await actCreate(db, uid, b));
      case "verify": return res.status(200).json(await actVerify(db, uid, b));
      case "deliver": return res.status(200).json(await actDeliver(db, uid, b));
      case "confirm": return res.status(200).json(await actConfirm(db, uid, b));
      case "dispute": return res.status(200).json(await actDispute(db, uid, b));
      case "refund": return res.status(200).json(await actRefund(db, uid, { ...decoded, email: admin ? decoded.email : "" }, b));
      case "release": if (!admin) throw new HttpError(403, "Admin only"); return res.status(200).json(await actRelease(db, b));
      case "sweep": if (!admin) throw new HttpError(403, "Admin only"); return res.status(200).json(await sweepRelease(db));
      default: throw bad("Unknown action");
    }
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error("pay error", e);
    return res.status(status).json({ error: e instanceof HttpError ? e.message : "Server error: " + String(e.message || e).slice(0, 200) });
  }
}
