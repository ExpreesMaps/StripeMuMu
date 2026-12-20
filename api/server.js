/* StripeMuMu API - server.js
   Jalankan lokal : npm install && npm start   (http://localhost:3000)
   Deploy         : Vercel / Render / Railway (lihat vercel.json), lalu isi APIB di index.html
   Pakai di web lain:
     fetch('https://API-ANDA.vercel.app/api/songs?limit=10',{headers:{'x-api-key':'AAA-XXXXX'}}).then(r=>r.json()).then(console.log)
*/
const express = require('express');
const cors = require('cors');

const SB_URL = process.env.SUPABASE_URL || 'https://luhthqwjggpnpzzrrdzn.supabase.co';
const SB_KEY = process.env.SUPABASE_KEY || 'sb_publishable_uTGVXAaa0q4737ZPjqFdog__MFsOUDa';
const LIMIT = +process.env.RATE_LIMIT || 60; // permintaan per menit per API key

const app = express();
// CORS: izinkan SEMUA domain (website mana pun boleh memanggil API ini)
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'x-api-key'], maxAge: 86400 }));
app.use(express.json({ limit: '3mb' }));

const sb = async (path, opt = {}) => {
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...opt, headers: { apikey: SB_KEY, 'Content-Type': 'application/json', ...opt.headers } });
  const t = await r.text(), j = t ? JSON.parse(t) : null;
  if (!r.ok) throw Object.assign(new Error((j && j.message) || 'Upstream error'), { status: r.status });
  return j;
};
const rpc = (f, a) => sb('rpc/' + f, { method: 'POST', body: JSON.stringify(a) });
const F = 'id,title,version,description,notes,category,dev_name,downloads,created_at';
const hits = new Map();

// ===== Paket + PPN 11% + Google Pay =====
// Aktivasi paket memakai SUPABASE_SERVICE_KEY (rahasia, hanya di environment server).
const PL = { free: { price: 0, mult: 1 }, pro: { price: 60000, mult: 3 }, team: { price: 120000, mult: 10 }, ent: { price: 1000000, mult: 50 } };
const PPN = 0.11, INKL = process.env.PPN_INKLUSIF === '1', PAY_MODE = process.env.PAY_MODE || 'live', AI_BASE = +process.env.AI_BASE_LIMIT || 5, SKEY = process.env.SUPABASE_SERVICE_KEY;
const price = (b, pct = 0) => { // PPN dihitung setelah diskon
  const d = Math.round(b * pct / 100);
  if (INKL) { const tot = b - d, x = Math.round(tot / (1 + PPN)); return { base: b, disc: d, ppn: tot - x, total: tot }; }
  const x = Math.round((b - d) * PPN); return { base: b, disc: d, ppn: x, total: b - d + x };
};
const TK = /^[a-f0-9]{48}$/;
const sv = async (path, opt = {}) => {
  if (!SKEY) throw new Error('SUPABASE_SERVICE_KEY belum diatur');
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...opt, headers: { apikey: SKEY, ...(SKEY.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + SKEY }), 'Content-Type': 'application/json', Prefer: 'return=representation', ...opt.headers } });
  const t = await r.text(), j = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error((j && j.message) || 'Supabase ' + r.status);
  return j;
};
// Midtrans Core API: token Google Pay dikirim sebagai credit_card.google_pay_token. Server key HANYA di environment.
const MT_KEY = process.env.MIDTRANS_SERVER_KEY, MT_URL = process.env.MIDTRANS_ENV === 'production' ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
const chargePSP = async ({ token, amount, orderId }) => {
  if (!MT_KEY) throw new Error('MIDTRANS_SERVER_KEY belum diatur');
  const r = await fetch(MT_URL + '/v2/charge', { method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(MT_KEY + ':').toString('base64') },
    body: JSON.stringify({ payment_type: 'credit_card', transaction_details: { order_id: orderId, gross_amount: amount }, credit_card: { google_pay_token: token } }) });
  const j = await r.json().catch(() => ({}));
  const ok = (j.transaction_status === 'capture' && (j.fraud_status || 'accept') === 'accept') || j.transaction_status === 'settlement';
  if (!ok) throw new Error(j.status_message || 'Pembayaran ditolak (' + (j.transaction_status || r.status) + ')');
  return j;
};
// Kode promo: tabel Supabase "promos" (lihat supabase-promo.sql). Sekali pakai per akun.
const promoHits = new Map();
const promoCheck = async (code, devId, plan) => {
  const c = String(code || '').trim(); if (!c) return null;
  if (!/^[A-Za-z0-9-]{3,32}$/.test(c)) throw new Error('Kode promo tidak valid');
  const [p] = await sv(`promos?select=*&code=ilike.${encodeURIComponent(c)}&limit=1`);
  if (!p || !p.active) throw new Error('Kode promo tidak valid');
  if ((p.expires_at && new Date(p.expires_at) < new Date()) || (p.max_uses != null && p.used >= p.max_uses)) throw new Error('Kode promo sudah habis atau kedaluwarsa');
  if (p.plans && p.plans.length && !p.plans.includes(plan)) throw new Error('Kode promo tidak berlaku untuk paket ini');
  if ((await sv(`promo_uses?select=code&dev_id=eq.${devId}&code=eq.${encodeURIComponent(p.code)}`)).length) throw new Error('Kode promo sudah dipakai');
  return p;
};
const planOf = async tk => { if (!TK.test(tk || '')) return 'free'; try { const j = await rpc('plan_get', { tk }); return PL[j && j.plan] ? j.plan : 'free'; } catch { return 'free'; } };
app.post('/pay/promo', async (req, res) => {
  try {
    const { tk, plan, code } = req.body || {};
    if (!PL[plan] || plan === 'free') return res.status(400).json({ error: 'Paket tidak valid' });
    if (!TK.test(tk || '')) return res.status(401).json({ error: 'Masuk sebagai developer dahulu' });
    const now = Date.now(), h = (promoHits.get(tk) || []).filter(x => now - x < 3600000);
    if (h.length >= 20) return res.status(429).json({ error: 'Terlalu banyak percobaan kode promo' });
    h.push(now); promoHits.set(tk, h);
    const [dev] = await sv(`devs?select=id&token=eq.${tk}`);
    if (!dev) return res.status(401).json({ error: 'Sesi developer tidak valid. Masuk lagi.' });
    const p = await promoCheck(code, dev.id, plan);
    if (!p) return res.status(400).json({ error: 'Kode promo tidak valid' });
    res.json({ code: p.code, note: p.note || 'Diskon ' + p.percent + '%', percent: p.percent, ...price(PL[plan].price, p.percent) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/pay/googlepay', async (req, res) => {
  try {
    const { tk, plan, paymentData, promo } = req.body || {};
    if (!PL[plan] || plan === 'free') return res.status(400).json({ error: 'Paket tidak valid' });
    if (!TK.test(tk || '')) return res.status(401).json({ error: 'Masuk sebagai developer dahulu' });
    const [dev] = await sv(`devs?select=id,plan,plan_until&token=eq.${tk}`);
    if (!dev) return res.status(401).json({ error: 'Sesi developer tidak valid. Masuk lagi.' });
    const pr = await promoCheck(promo, dev.id, plan), p = price(PL[plan].price, pr ? pr.percent : 0);
    if (p.total > 0) { // berbayar: wajib token Google Pay; total hitungan SERVER, bukan dari browser
      const token = paymentData && paymentData.paymentMethodData && paymentData.paymentMethodData.tokenizationData && paymentData.paymentMethodData.tokenizationData.token;
      if (!token) return res.status(400).json({ error: 'Data pembayaran kosong' });
      if (PAY_MODE !== 'test') await chargePSP({ token, amount: p.total, orderId: `SMM-${Date.now()}-${dev.id.slice(0, 8)}` });
    }
    if (pr) { await sv('promo_uses', { method: 'POST', body: JSON.stringify({ dev_id: dev.id, code: pr.code }) }); await sv(`promos?code=eq.${encodeURIComponent(pr.code)}`, { method: 'PATCH', body: JSON.stringify({ used: pr.used + 1 }) }); }
    const now = Date.now(), cur = dev.plan_until ? new Date(dev.plan_until).getTime() : 0, start = dev.plan === plan && cur > now ? cur : now, until = new Date(start + 30 * 864e5).toISOString();
    await sv('payments', { method: 'POST', body: JSON.stringify({ dev_id: dev.id, plan, base: p.base, disc: p.disc, ppn: p.ppn, total: p.total, promo: pr ? pr.code : null, status: p.total === 0 ? 'promo' : PAY_MODE === 'test' ? 'test' : 'paid' }) });
    await sv(`devs?id=eq.${dev.id}`, { method: 'PATCH', body: JSON.stringify({ plan, plan_until: until }) });
    res.json({ plan, until, ...p });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// ===== AI Instant (Claude). Kunci HANYA dari environment: ANTHROPIC_API_KEY =====
const AKEY = process.env.ANTHROPIC_API_KEY, MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const ORIGIN = process.env.ALLOWED_ORIGIN; // contoh: https://stripemumu.vercel.app
let downUntil = 0, pinged = { t: 0, ok: false };
const aiHits = new Map();
const SYS = `Anda komposer untuk aplikasi notasi StripeMuMu. SELALU panggil alat make_song.
Pitch: C4, F#3, Bb4 (oktaf ilmiah) atau R untuk rehat. beats: 1 = not seperempat (0.5 = seperdelapan, 2 = setengah, 4 = penuh).
Buat lagu 8-32 birama dengan melodi jelas. Semua track harus punya total beats yang sama. Maksimal 6 track.
Instrumen (id): piano, grand, gitar, klasik, listrik, ukulele, bas, kontra, drum, harpa, biola, selo, seruling, klarinet, saks, trompet, organ, marimba, synth, pad, angklung, saron.
Drum: pitch C4-D#4 = kick, E4-G4 = snare, G#4-B4 = hi-hat.
Jika gambar berisi partitur, salin not seteliti mungkin; jika bukan, buat lagu yang terinspirasi suasana gambar. Nama lagu dalam bahasa pengguna.`;
const TOOL = { name: 'make_song', description: 'Hasilkan lagu lengkap', input_schema: { type: 'object', required: ['name', 'tempo', 'time_signature', 'key', 'tracks'], properties: {
  name: { type: 'string' }, tempo: { type: 'integer', minimum: 30, maximum: 300 }, time_signature: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
  key: { type: 'string', description: 'Contoh: C, G, F, Am, Bb' },
  tracks: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'object', required: ['instrument', 'notes'], properties: { instrument: { type: 'string' },
    notes: { type: 'array', items: { type: 'object', required: ['pitch', 'beats'], properties: { pitch: { type: 'string' }, beats: { type: 'number' } } } } } } } } } };
const aiUp = async () => {
  if (process.env.AI_MAINTENANCE === '1' || !AKEY || Date.now() < downUntil) return false;
  if (Date.now() - pinged.t < 60000) return pinged.ok;
  try { const r = await fetch('https://api.anthropic.com/v1/models?limit=1', { headers: { 'x-api-key': AKEY, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(4000) });
    pinged = { t: Date.now(), ok: r.ok }; if (r.status >= 500) downUntil = Date.now() + 120000; } catch { pinged = { t: Date.now(), ok: false }; }
  return pinged.ok;
};
const aiWho = async tk => { const plan = await planOf(tk), id = plan === 'free' && !TK.test(tk || '') ? null : 'u:' + tk; return { plan, lim: AI_BASE * PL[plan].mult, id }; };
app.get('/ai/status', async (req, res) => {
  const tk = String(req.query.tk || ''), w = await aiWho(tk), id = w.id || 'ip:' + (req.get('x-forwarded-for') || req.ip), used = (aiHits.get(id) || []).filter(t => Date.now() - t < 86400000).length;
  res.json({ ok: await aiUp(), maintenance: process.env.AI_MAINTENANCE === '1' || Date.now() < downUntil, plan: w.plan, limit: w.lim, left: Math.max(0, w.lim - used) });
});
app.post('/ai/song', async (req, res) => {
  if (ORIGIN && req.get('origin') !== ORIGIN) return res.status(403).json({ error: 'Origin tidak diizinkan' });
  const w = await aiWho(String(req.body.tk || '')), ip = w.id || 'ip:' + (req.get('x-forwarded-for') || req.ip), now = Date.now(), h = (aiHits.get(ip) || []).filter(t => now - t < 86400000);
  if (h.length >= w.lim) return res.status(429).json({ error: `Batas Claude harian paket ${w.plan} tercapai (${w.lim})` });
  const prompt = String(req.body.prompt || '').slice(0, 600), image = req.body.image;
  if (image && (typeof image !== 'string' || image.length > 2.5e6)) return res.status(400).json({ error: 'Gambar terlalu besar' });
  if (!prompt && !image) return res.status(400).json({ error: 'Isi permintaan atau gambar' });
  if (!(await aiUp())) return res.status(503).json({ error: 'AI Instant sedang pemeliharaan' });
  h.push(now); aiHits.set(ip, h);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(55000),
      headers: { 'x-api-key': AKEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, system: SYS, tools: [TOOL], tool_choice: { type: 'tool', name: 'make_song' },
        messages: [{ role: 'user', content: [...(image ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }] : []), { type: 'text', text: prompt || 'Buat lagu dari gambar ini.' }] }] }) });
    const j = await r.json();
    if (!r.ok) { if (r.status >= 500 || r.status === 529 || r.status === 401 || r.status === 403) { downUntil = Date.now() + 120000; return res.status(503).json({ error: 'AI Instant sedang pemeliharaan' }); } return res.status(502).json({ error: (j.error && j.error.message) || 'Gagal memanggil Claude' }); }
    const use = (j.content || []).find(c => c.type === 'tool_use');
    if (!use) return res.status(502).json({ error: 'Claude tidak menghasilkan lagu' });
    res.json({ song: use.input, left: w.lim - h.length, limit: w.lim });
  } catch (e) { downUntil = Date.now() + 60000; res.status(503).json({ error: 'AI Instant sedang pemeliharaan' }); }
});

app.get('/', (req, res) => res.json({
  name: 'StripeMuMu API', musik: 'GET /api/songs , GET /api/songs/:id',
  auth: 'Header x-api-key: AAA-XXXXX (buat di aplikasi: Akun Developer > API)',
  query: 'q, category, limit (maks 100), offset'
}));
app.get('/health', (req, res) => res.json({ ok: true }));

// Autentikasi API key + pembatas laju
app.use('/api', async (req, res, next) => {
  const key = String(req.get('x-api-key') || req.query.key || '').trim().toUpperCase();
  if (!/^[A-Z]{3}-[A-Z0-9]{5}$/.test(key)) return res.status(401).json({ error: 'API key tidak ada atau formatnya salah (AAA-XXXXX)' });
  const now = Date.now(), h = (hits.get(key) || []).filter(t => now - t < 60000);
  if (h.length >= LIMIT) return res.status(429).json({ error: 'Terlalu banyak permintaan, coba lagi sebentar' });
  h.push(now); hits.set(key, h);
  try {
    const dev = await rpc('api_check', { k: key });
    if (!dev) return res.status(403).json({ error: 'API key tidak valid' });
    req.dev = dev; next();
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/me', (req, res) => res.json({ developer: req.dev }));

app.get('/api/songs', async (req, res) => {
  try {
    const q = String(req.query.q || '').replace(/[(),*%&#]/g, '').trim();
    const f = ['select=' + F, 'order=downloads.desc,created_at.desc', 'limit=' + Math.min(100, +req.query.limit || 20), 'offset=' + (+req.query.offset || 0)];
    if (q) f.push(`or=(title.ilike.*${encodeURIComponent(q)}*,dev_name.ilike.*${encodeURIComponent(q)}*)`);
    if (req.query.category) f.push('category=eq.' + encodeURIComponent(String(req.query.category)));
    const songs = await sb('songs?' + f.join('&'));
    res.json({ count: songs.length, songs });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.get('/api/songs/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'ID lagu tidak valid' });
  try {
    const [m] = await sb(`songs?select=${F}&id=eq.${id}`);
    if (!m) return res.status(404).json({ error: 'Lagu tidak ditemukan' });
    res.json({ ...m, data: await rpc('song_download', { i: id }) }); // data = isi musik (JSON StripeMuMu)
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.use((req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));

module.exports = app; // dipakai Vercel
if (require.main === module) {
  const P = process.env.PORT || 3000;
  app.listen(P, () => console.log('StripeMuMu API berjalan di http://localhost:' + P));
}
