// /api/cron-daily.js — SKINARIO daily agent (Phase 1)
// Runs once a day from Vercel Cron (see vercel.json). It:
//   1. Makes sure today's quiz exists (generates + saves it if missing)
//   2. Emails Dr. Jay a short report (success OR failure with the real reason)
//
// Environment variables needed in Vercel:
//   CRON_SECRET               any long random text (Vercel sends it automatically to cron calls)
//   FIREBASE_SERVICE_ACCOUNT  the full service-account JSON from Firebase Console
//   GEMINI_API_KEY            same key already used by /api/generate (needed for the Monday event scout)
//   RESEND_API_KEY            from resend.com (free plan)
//   ALERT_EMAIL               the email that receives the report
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { sweepRelease } from "./pay.js";

export const config = { maxDuration: 60 };

function getDb() {
  if (!getApps().length) {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    initializeApp({ credential: cert(sa) });
  }
  return getFirestore();
}

async function sendEmail(subject, html) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.ALERT_EMAIL;
  if (!key || !to) { console.error("Email not configured (RESEND_API_KEY / ALERT_EMAIL)"); return false; }
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "SKINARIO Agent <onboarding@resend.dev>", to: [to], subject, html }),
    });
    if (!r.ok) console.error("Resend error", r.status, (await r.text()).slice(0, 300));
    return r.ok;
  } catch (e) { console.error("Email failed", e); return false; }
}

async function callGenerate(host) {
  const r = await fetch(`https://${host}/api/generate`, { method: "POST" });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}


// ═══ EVENT SCOUT — finds upcoming aesthetic-medicine events (Mondays, or add ?events=1 to force) ═══
// Uses Gemini with Google Search grounding, so every event comes from a real web page.
// Nothing is published directly: results go to Firestore "eventSuggestions" for Dr. Jay to approve.
const EVENT_QUERIES = [
  "upcoming aesthetic medicine, dermatology, cosmetology and cosmetic surgery conferences and workshops in India",
  "upcoming Botox filler laser hair transplant masterclass and CME in India for doctors",
  "upcoming international aesthetic medicine congress and dermatology conference 2027 (IMCAS, AMWC, ISAPS, FellowCon, ACSICON, CUTICON, IADVL)",
];
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const isoOk = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "") && !isNaN(new Date(d + "T12:00:00Z"));

async function geminiSearch(prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY not configured");
  let lastErr = "";
  for (const model of ["gemini-2.5-flash", "gemini-flash-latest"]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.1 } }),
    });
    if (r.ok) {
      const j = await r.json();
      return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
    }
    lastErr = `${model} HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
  }
  throw new Error(lastErr);
}

async function scoutEvents(db, today) {
  const out = { found: 0, added: 0, dupes: 0, errors: [] };
  const [evSnap, sgSnap] = await Promise.all([db.collection("events").get(), db.collection("eventSuggestions").get()]);
  const seen = new Set();
  evSnap.forEach(d => { const e = d.data(); seen.add(norm(e.title) + (e.date || "")); });
  sgSnap.forEach(d => { const e = d.data(); seen.add(norm(e.title) + (e.date || "")); });
  for (const q of EVENT_QUERIES) {
    try {
      const prompt = `Today is ${today}. Search the web for: ${q}.
Return ONLY a JSON array (no markdown, no commentary) of up to 8 REAL events that start on or after ${today}. Each item:
{"title":"","cat":"Conference|Workshop|Masterclass|Webinar|Product Launch|Course Deadline|Other","date":"YYYY-MM-DD","endDate":"YYYY-MM-DD or empty","time":"","location":"City, Country or Online","organizer":"","body":"2-3 factual sentences from the source page","speakers":"comma separated or empty","regUrl":"official page URL","pricingType":"free|paid"}
Rules: include an event ONLY if you found a web page that states its exact date and the page URL is the official event/organizer page. Never guess dates or invent events. If unsure, leave it out. Return [] if nothing found.`;
      const text = await geminiSearch(prompt);
      const m = text.match(/\[[\s\S]*\]/);
      if (!m) continue;
      let arr = []; try { arr = JSON.parse(m[0]); } catch (e) { out.errors.push("bad JSON"); continue; }
      for (const e of arr) {
        out.found++;
        if (!e || !e.title || !isoOk(e.date) || e.date < today || !/^https?:\/\//.test(e.regUrl || "")) continue;
        const k = norm(e.title) + e.date;
        if (seen.has(k)) { out.dupes++; continue; }
        seen.add(k);
        await db.collection("eventSuggestions").add({
          title: String(e.title).slice(0, 160), cat: e.cat || "Conference", date: e.date,
          endDate: isoOk(e.endDate) ? e.endDate : "", time: String(e.time || "").slice(0, 80),
          location: String(e.location || "").slice(0, 120), organizer: String(e.organizer || "").slice(0, 120),
          body: String(e.body || "").slice(0, 900), speakers: String(e.speakers || "").slice(0, 300),
          regUrl: e.regUrl, regType: "external", regCta: "Official event page",
          pricingType: e.pricingType === "free" ? "free" : "paid",
          status: "pending", source: "agent", createdAt: FieldValue.serverTimestamp(),
        });
        out.added++;
      }
    } catch (err) { out.errors.push(String(err.message || err).slice(0, 200)); }
  }
  return out;
}

export default async function handler(req, res) {
  // Only Vercel Cron (which sends the secret) may run this
  const secret = process.env.CRON_SECRET;
  const authz = req.headers.authorization || "";
  const isCron = !!secret && authz === `Bearer ${secret}`;
  if (!isCron) {
    // "Find events now" button: a signed-in SKINARIO admin may run ONLY the event search (checked with their Firebase login token)
    try {
      getDb();
      const decoded = await getAuth().verifyIdToken(authz.replace(/^Bearer\s+/i, ""));
      const admins = ["drjpatil@gmail.com", "absoluteinstituteedu@gmail.com"];
      if (!admins.includes(String(decoded.email || "").toLowerCase())) throw new Error("not admin");
    } catch (e) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    try {
      const ev = await scoutEvents(getDb(), new Date().toISOString().split("T")[0]);
      return res.status(200).json({ ok: true, manual: true, ...ev });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
    }
  }

  const lines = [];
  let failed = false;
  try {
    const db = getDb();
    // Same "today" the app uses (UTC date string, e.g. 2026-11-15)
    const today = new Date().toISOString().split("T")[0];

    const existing = await db.collection("quizzes").where("date", "==", today).limit(1).get();
    if (!existing.empty) {
      lines.push(`✅ Today's quiz (${today}) already existed — nothing to do.`);
    } else {
      let result = await callGenerate(req.headers.host);
      if (!result.data?.ok) {            // one retry after 4 seconds
        await new Promise(r => setTimeout(r, 4000));
        result = await callGenerate(req.headers.host);
      }
      const q = result.data?.quiz;
      if (result.data?.ok && q && q.question && Array.isArray(q.opts) && q.opts.length >= 3) {
        const ref = await db.collection("quizzes").add({
          date: today, cat: q.cat, diff: q.diff, scen: q.scen || "", question: q.question,
          opts: q.opts.slice(0, 3), ci: typeof q.ci === "number" ? q.ci : 0, expl: q.expl || "",
          answers: {}, comments: [], autoGenerated: true,
          createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        });
        lines.push(`✅ Today's quiz created (${q.cat} · ${q.diff}). Id: ${ref.id}`);
      } else {
        failed = true;
        const why = result.data?.details || result.data?.error || `HTTP ${result.status}`;
        lines.push(`❌ Could NOT create today's quiz.<br><b>Reason from Google/Gemini:</b><br><code>${String(why).slice(0, 700).replace(/</g, "&lt;")}</code>`);
        if (/402|RESOURCE_EXHAUSTED|credit|quota|billing/i.test(String(why))) {
          lines.push(`👉 Looks like a billing/credit problem. Top up at <a href="https://ai.studio/projects">ai.studio/projects</a>.`);
        }
      }
    }

    if (new Date().getUTCDay() === 1 || req.query?.events === "1") {
      const ev = await scoutEvents(db, today);
      lines.push(`📅 Event scout: ${ev.added} new suggestion(s) waiting for your approval (Admin → Events → Suggested). ${ev.dupes} duplicate(s) skipped.` + (ev.errors.length ? `<br>⚠️ ${ev.errors.join(" | ").replace(/</g, "&lt;")}` : ""));
    }

    // Marketplace: release supplier payouts whose 72h hold after delivery is over (skips disputed orders)
    try {
      if (process.env.RAZORPAY_KEY_ID) {
        const sw = await sweepRelease(db);
        lines.push(`💸 Supplier payouts released today: ${sw.released} · still on hold: ${sw.held}` + (sw.errors.length ? `<br>⚠️ ${sw.errors.join(" | ").replace(/</g, "&lt;")}` : ""));
      }
    } catch (e) { lines.push(`⚠️ Payout sweep failed: <code>${String(e.message || e).slice(0, 300).replace(/</g, "&lt;")}</code>`); }

    const users = await db.collection("users").count().get();
    lines.push(`👥 Total members: ${users.data().count}`);
  } catch (e) {
    failed = true;
    console.error("cron-daily error", e);
    lines.push(`❌ Agent error: <code>${String(e.message || e).slice(0, 500).replace(/</g, "&lt;")}</code>`);
  }

  const subject = failed ? "⚠️ SKINARIO daily check — ACTION NEEDED" : "✅ SKINARIO daily check — all good";
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6"><h3>${subject}</h3>${lines.map(l => `<p>${l}</p>`).join("")}<p style="color:#888;font-size:12px">Sent by the SKINARIO agent · skinario.app</p></div>`;
  const emailed = await sendEmail(subject, html);
  return res.status(failed ? 500 : 200).json({ ok: !failed, emailed, lines });
}
