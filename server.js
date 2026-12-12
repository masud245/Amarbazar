const express = require("express");
const admin = require("firebase-admin");
const path = require("path");

// ---------- Firebase Admin (সার্ভিস অ্যাকাউন্ট JSON environment variable-এ থাকবে) ----------
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT সেট করুন (সার্ভিস অ্যাকাউন্ট JSON)");
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const ADMIN_EMAIL = "masudbd10k@gmail.com"; // একমাত্র স্থায়ী অ্যাডমিন

const app = express();
app.use(express.json({ limit: "20kb" }));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

const str = (v, max = 100) => String(v ?? "").trim().slice(0, max);
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : "সার্ভারে সমস্যা হয়েছে" });
});
const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- সাইন ইন যাচাই (Google/Firebase টোকেন) ----------
async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    const d = await admin.auth().verifyIdToken(t);
    const email = (d.email || "").toLowerCase();
    req.user = {
      uid: d.uid,
      name: d.name || email.split("@")[0] || "ইউজার",
      email,
      admin: !!d.email_verified && email === ADMIN_EMAIL,
    };
    next();
  } catch {
    res.status(401).json({ error: "আগে সাইন ইন করুন" });
  }
}
const adminOnly = (req, res, next) =>
  req.user.admin ? next() : res.status(403).json({ error: "শুধু অ্যাডমিন করতে পারবে" });

// ---------- সেটিংস ----------
const settingsRef = db.doc("config/main");
async function getSettings() {
  const s = await settingsRef.get();
  return s.exists ? s.data() : { commission: 5, delivery: 60 };
}
app.get("/api/me", auth, (req, res) => res.json(req.user));
app.get("/api/settings", wrap(async (req, res) => res.json(await getSettings())));
app.put("/api/settings", auth, adminOnly, wrap(async (req, res) => {
  const commission = Number(req.body.commission), delivery = Number(req.body.delivery);
  if (!(commission >= 0 && commission <= 100) || !(delivery >= 0)) throw fail(400, "ভুল মান");
  await settingsRef.set({ commission, delivery });
  res.json({ commission, delivery });
}));

// ---------- ওয়েবসাইটের লেখা ও ক্যাটাগরি (শুধু অ্যাডমিন বদলাতে পারে) ----------
const contentRef = db.doc("config/content");
const DEFAULT_CONTENT = {
  brand: "আমার বাজার",
  heroTitle: "সারা বাংলাদেশের সবজির আজকের দাম, এক জায়গায়",
  heroText: "৬৪ জেলার বাজারদর দেখুন। সরাসরি বিক্রেতার কাছ থেকে সবজি অর্ডার করুন। নিজের সবজি বিক্রি করতে লিস্টিং দিন।",
  footer: "আমার বাজার · সবজির দাম ও কেনাবেচা, সারা বাংলাদেশ",
  categories: [
    { n: "ফল সবজি", e: "🍅" }, { n: "কন্দ ও মূল", e: "🥔" }, { n: "শাক", e: "🥬" },
    { n: "মসলা", e: "🧅" }, { n: "অন্যান্য", e: "🥒" },
  ],
};
async function getContent() {
  const s = await contentRef.get();
  return { ...DEFAULT_CONTENT, ...(s.exists ? s.data() : {}) };
}
app.get("/api/content", wrap(async (req, res) => res.json(await getContent())));
app.put("/api/content", auth, adminOnly, wrap(async (req, res) => {
  const next = await getContent(), b = req.body;
  for (const [k, max] of [["brand", 30], ["heroTitle", 120], ["heroText", 300], ["footer", 160]]) {
    if (b[k] === undefined) continue;
    const v = str(b[k], max);
    if (!v) throw fail(400, "খালি রাখা যাবে না");
    next[k] = v;
  }
  if (b.categories !== undefined) {
    const c = (Array.isArray(b.categories) ? b.categories : []).slice(0, 12)
      .map((x) => ({ n: str(x.n, 24), e: str(x.e, 8) })).filter((x) => x.n);
    if (!c.length) throw fail(400, "কমপক্ষে একটি ক্যাটাগরি দিন");
    next.categories = c;
  }
  await contentRef.set(next);
  res.json(next);
}));

// ---------- লিস্টিং ----------
async function fetchListings({ district, upazila }) {
  let q = db.collection("listings");
  q = district ? q.where("district", "==", district) : q.orderBy("at", "desc").limit(500);
  const snap = await q.get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => !upazila || p.upazila.includes(upazila))
    .sort((a, b) => b.at - a.at);
}
app.get("/api/listings", wrap(async (req, res) => res.json(await fetchListings(req.query))));

app.post("/api/listings", auth, wrap(async (req, res) => {
  const b = req.body, price = Number(b.price), qty = Number(b.qty);
  const p = {
    uid: req.user.uid, seller: req.user.name,
    name: str(b.name, 40), cat: str(b.cat, 30),
    price, qty, district: str(b.district, 30), upazila: str(b.upazila, 40), phone: str(b.phone, 20),
    at: Date.now(),
  };
  if (!p.name || !p.cat || !p.district || !p.upazila || !(price > 0) || !(qty > 0)) throw fail(400, "সব তথ্য ঠিকমতো দিন");
  const ref = await db.collection("listings").add(p);
  res.json({ id: ref.id, ...p });
}));

app.put("/api/listings/:id", auth, wrap(async (req, res) => {
  const ref = db.doc("listings/" + req.params.id), s = await ref.get();
  if (!s.exists) throw fail(404, "পাওয়া যায়নি");
  if (s.data().uid !== req.user.uid && !req.user.admin) throw fail(403, "অনুমতি নেই");
  const b = req.body, price = Number(b.price), qty = Number(b.qty);
  const u = { name: str(b.name, 40), cat: str(b.cat, 30), price, qty, district: str(b.district, 30), upazila: str(b.upazila, 40), phone: str(b.phone, 20) };
  if (!u.name || !u.cat || !u.district || !u.upazila || !(price > 0) || !(qty > 0)) throw fail(400, "সব তথ্য ঠিকমতো দিন");
  await ref.update(u);
  res.json({ id: ref.id, ...s.data(), ...u });
}));

app.delete("/api/listings/:id", auth, wrap(async (req, res) => {
  const ref = db.doc("listings/" + req.params.id), s = await ref.get();
  if (!s.exists) throw fail(404, "পাওয়া যায়নি");
  if (s.data().uid !== req.user.uid && !req.user.admin) throw fail(403, "অনুমতি নেই");
  await ref.delete();
  res.json({ ok: true });
}));

// ---------- দামের রেঞ্জ ----------
app.get("/api/ranges", wrap(async (req, res) => {
  const g = {};
  (await fetchListings(req.query)).forEach((p) => {
    const r = (g[p.name] ||= { name: p.name, min: p.price, max: p.price, count: 0 });
    r.min = Math.min(r.min, p.price);
    r.max = Math.max(r.max, p.price);
    r.count++;
  });
  res.json(Object.values(g));
}));

// ---------- অর্ডার (মোট দাম সবসময় সার্ভারে হিসাব হয়) ----------
app.post("/api/orders", auth, wrap(async (req, res) => {
  const qty = Number(req.body.qty);
  const name = str(req.body.name, 60), phone = str(req.body.phone, 20), addr = str(req.body.address, 200);
  if (!name || !phone || !addr) throw fail(400, "নাম, মোবাইল ও ঠিকানা দিন");
  const set = await getSettings();
  const lref = db.doc("listings/" + str(req.body.listingId, 40)), oref = db.collection("orders").doc();
  const order = await db.runTransaction(async (t) => {
    const s = await t.get(lref);
    if (!s.exists) throw fail(404, "লিস্টিং পাওয়া যায়নি");
    const p = s.data();
    if (p.uid === req.user.uid) throw fail(400, "নিজের লিস্টিং নিজে কেনা যায় না");
    if (!(qty > 0) || qty > p.qty) throw fail(400, "পরিমাণ ঠিক নেই");
    const subtotal = p.price * qty;
    const commission = +(subtotal * set.commission / 100).toFixed(2);
    const o = {
      uid: req.user.uid, listingId: s.id, item: p.name, seller: p.seller, qty,
      name, phone, addr, subtotal, commission, delivery: set.delivery,
      total: subtotal + commission + set.delivery, payment: "ক্যাশ অন ডেলিভারি", status: "নতুন", at: Date.now(),
    };
    p.qty - qty <= 0 ? t.delete(lref) : t.update(lref, { qty: p.qty - qty });
    t.set(oref, o);
    return o;
  });
  res.json({ id: oref.id, ...order });
}));

app.get("/api/orders", auth, wrap(async (req, res) => {
  const col = db.collection("orders");
  const snap = await (req.user.admin ? col.orderBy("at", "desc").limit(200) : col.where("uid", "==", req.user.uid)).get();
  res.json(snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => b.at - a.at));
}));

app.patch("/api/orders/:id", auth, adminOnly, wrap(async (req, res) => {
  if (!["নতুন", "পাঠানো হয়েছে", "ডেলিভারি হয়েছে", "বাতিল"].includes(req.body.status)) throw fail(400, "ভুল অবস্থা");
  await db.doc("orders/" + req.params.id).update({ status: req.body.status });
  res.json({ ok: true });
}));

const PORT = process.env.PORT || 3000;
if (require.main === module) app.listen(PORT, () => console.log("আমার বাজার চলছে: http://localhost:" + PORT));
module.exports = app;
