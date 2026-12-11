'use strict';
/* خادم 3ALM ELSHABAB — بدون أي أطر خارجية. يتطلب Node.js 22+ وقاعدة بيانات MySQL (عبر mysql2).
   المخطط والترحيل في server/db.js، والملفات (الصور والإيصالات) في server/storage.js.
   - كل التحقق والصلاحيات هنا على الخادم؛ الواجهة الأمامية للعرض فقط.
   - كلمات المرور: scrypt مع ملح عشوائي. أكواد المالكين: تُخزَّن كتجزئة SHA-256 ولا تظهر كاملة إلا لحظة إنشائها. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const db = require('./db');
const { createStorage } = require('./storage');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) { /* لا يوجد ملف .env: نستخدم متغيرات البيئة فقط */ }
const PORT = +process.env.PORT || 3000;
const LEGACY_ROOT = path.join(__dirname, '..', 'public'), DIST = path.join(__dirname, '..', 'frontend', 'dist');   // الواجهة المبنية (React) إن وُجدت، وإلا صفحات public/ القديمة
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
/* التخزين: الافتراضي BLOB داخل MySQL (نفس الواجهة في server/storage.js)؛ قرص محلي في التطوير، أو R2 لو طُلب صراحةً */
const storage = createStorage({ root: DATA, pool: db.pool });   // المفاتيح: uploads/<file> للصور، receipts/<file> للإيصالات الخاصة
const UPLOADS = path.join(DATA, 'uploads');   // مجلد الصور في وضع القرص المحلي فقط
const MIME_BY_EXT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';
const SESSION_MS = 7 * 24 * 3600 * 1000, CANCEL_HOURS = 24, MAX_DAYS = 60, MAX_DURATION = 3, MAX_IMAGES = 8;
if (storage.driver === 'local') fs.mkdirSync(UPLOADS, { recursive: true });

/* المخطط كامل (CREATE TABLE IF NOT EXISTS + الفهارس + المفاتيح الأجنبية) في server/db.js ويُنشأ عند التشغيل. */

/* البريد والرسائل: بدون إعدادات لا يفشل شيء، الرسائل تُطبع في السجل فقط */
const mail = require('./mail'), sms = require('./sms'), google = require('./google');

const TYPES = { '11': ['Stadium 11', 22], '7': ['7-a-Side', 14], '5': ['5-a-Side', 10], indoor: ['Indoor', 10] };
const now = () => Date.now();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const pad = n => String(n).padStart(2, '0');
const pub = a => { const p = a ? a + '.' : ''; return p + 'published=1 AND (' + p + "owner_id IS NULL OR " + p + "owner_id IN (SELECT id FROM users WHERE status='active'))"; };
/* حجز بدون حساب: الحجز يُسجَّل باسم حساب الزائر (لا أحد يستطيع الدخول إليه) ثم يُحوَّل لحساب اللاعب بعد تسجيل الدخول */
const GUEST_EMAIL = 'guest@3almelshabab.com';
let guestIdCache = null;
async function guestUserId() {
  if (guestIdCache == null) { const g = await db.one('SELECT id FROM users WHERE email=?', [GUEST_EMAIL]); guestIdCache = g ? g.id : 0; }
  return guestIdCache || null;
}
/* مفتاح الحجز بدون حساب = رمز التحقق الخاص بالحجز (لا يظهر إلا لمن أنشأه) */
const guestKeyOk = (row, k) => {
  const a = String(k || '').trim(), b = String((row && row.verify_code) || '');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
/* رابط الموقع العام (لروابط البريد) — بدون شرطة في الآخر */
const appBase = () => (process.env.APP_URL || '').trim().replace(/\/+$/, '');

/* ---------- كلمات المرور ---------- */
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
async function hashPw(pw) { const salt = crypto.randomBytes(16); return 'scrypt$' + salt.toString('hex') + '$' + (await scrypt(pw, salt)).toString('hex'); }
async function checkPw(pw, stored) {
  const [alg, salt, h] = String(stored).split('$'); if (alg !== 'scrypt') return false;
  const k = await scrypt(pw, Buffer.from(salt, 'hex')), b = Buffer.from(h, 'hex');
  return k.length === b.length && crypto.timingSafeEqual(k, b);
}
const DUMMY_HASH = 'scrypt$' + '00'.repeat(16) + '$' + '00'.repeat(64);

/* ---------- حساب المسؤول الأول + بيانات الملاعب الأولية ---------- */
async function bootstrap() {
  await db.migrate();   // ينشئ الجداول والفهارس والمفاتيح الأجنبية (آمن للتكرار عند كل تشغيل)
  /* فحص التخزين مرة عند التشغيل: يكتب ملفًا صغيرًا ويقراه ويمسحه — يظهر في السجل أوّل ما يشتغل الخادم */
  try {
    const okStore = await storage.healthcheck();
    console.log('[التخزين] ' + storage.driver + (storage.driver === 'mysql' ? ' (داخل قاعدة البيانات)' : storage.driver === 'local' ? ' (ملفات على القرص: ' + DATA + ')' : '') + ' — ' + (okStore ? 'يعمل' : 'فشل الفحص'));
    if (!okStore) console.error('[التخزين] فشل فحص الكتابة والقراءة — راجع إعدادات قاعدة البيانات');
  } catch (e) { console.error('[التخزين] تعذّر فحص التخزين: ' + e.message); }
  if (!(await db.one("SELECT 1 x FROM users WHERE role='admin'"))) {
    const email = (process.env.ADMIN_EMAIL || 'admin@3almelshabab.com').toLowerCase();
    const given = process.env.ADMIN_PASSWORD, pw = given || crypto.randomBytes(12).toString('base64url');
    if (given && !pwOk(given)) { console.error('ADMIN_PASSWORD لا يحقق شروط كلمة المرور (8 أحرف على الأقل، حرف كبير وصغير ورقم).'); process.exit(1); }
    await db.run("INSERT INTO users(name,email,phone,role,pass_hash,created_at) VALUES(?,?,?,?,?,?)", ['Admin', email, '', 'admin', await hashPw(pw), now()]);
    console.log('\n=== تم إنشاء حساب المسؤول ===\n البريد: ' + email + (given ? '\n كلمة المرور: (من ADMIN_PASSWORD)' : '\n كلمة المرور: ' + pw + '   <-- تظهر مرة واحدة فقط، احفظها الآن') + '\n=============================\n');
  }
  /* ترحيل بريد المسؤول: لو تغيّر ADMIN_EMAIL نحدّث بريد حساب المسؤول الحالي (بدون لمس كلمة المرور أو أي عمود آخر) */
  try {
    const target = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const adm = target ? await db.one("SELECT id,email FROM users WHERE role='admin' ORDER BY created_at, id LIMIT 1") : null;
    if (adm && String(adm.email).toLowerCase() !== target) {
      if (await db.one('SELECT 1 x FROM users WHERE email=? AND id<>?', [target, adm.id])) console.warn('تعذّر تحديث بريد المسؤول: البريد ' + target + ' مستخدم في حساب آخر');
      else { await db.run('UPDATE users SET email=? WHERE id=?', [target, adm.id]); console.log('تم تحديث بريد المسؤول إلى ' + target); }
    }
  } catch (e) { console.error('تعذّر تحديث بريد المسؤول:', e.message); }
  /* حساب الزائر: مالك الحجوزات التي تُنشأ بدون تسجيل دخول (كلمة مروره عشوائية ولا يمكن الدخول به) */
  if (!(await db.one('SELECT 1 x FROM users WHERE email=?', [GUEST_EMAIL])))
    await db.run("INSERT INTO users(name,email,phone,role,pass_hash,created_at) VALUES(?,?,'','user',?,?)", ['زائر', GUEST_EMAIL, await hashPw(crypto.randomBytes(32).toString('hex')), now()]);
  if (!(await db.one('SELECT 1 x FROM stadiums'))) {
    for (const s of JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-stadiums.json'), 'utf8')))
      await db.run('INSERT INTO stadiums(id,owner_id,name,location,location_ar,type,type_label,players,price,rating,features,images,bookable,published,open_hour,close_hour,surface,size,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?)',
        [s.id, null, s.name, s.location, s.locationAr, s.type, s.typeLabel, s.players, s.price, s.rating, JSON.stringify(s.features), JSON.stringify([s.image]), s.bookable ? 1 : 0, s.open, s.close, s.surface, s.size, s.desc, now(), now()]);
  }
  /* الحجوزات القديمة التي أُنشئت قبل إضافة رمز التحقق: نمنحها رمزًا خاصًا مرة واحدة */
  const noCode = await db.q('SELECT id FROM bookings WHERE verify_code IS NULL');
  for (const b of noCode) await db.run('UPDATE bookings SET verify_code=? WHERE id=?', [await newVerifyCode(), b.id]);
  if (noCode.length) console.log('تم توليد رمز تحقق لـ ' + noCode.length + ' حجز قديم');
  /* إحداثيات تقريبية للملاعب الستة الأولى (مرة واحدة فقط): تُعدَّل من لوحة التحكم، ولا تُفرض مجددًا بعد ذلك */
  if (!(await db.one("SELECT 1 x FROM meta WHERE k='seed_coords'"))) {
    for (const s of JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-stadiums.json'), 'utf8')))
      if (s.lat != null) await db.run('UPDATE stadiums SET lat=?, lng=? WHERE id=? AND owner_id IS NULL AND lat IS NULL AND lng IS NULL', [s.lat, s.lng, s.id]);
    await db.run("INSERT INTO meta(k,v) VALUES('seed_coords','1')");
  }
}

/* ---------- أدوات ---------- */
const MSG = {
  required: 'هذا الحقل مطلوب', email: 'صيغة البريد الإلكتروني غير صحيحة', phone: 'أدخل رقم موبايل مصري صحيح (مثال: 01012345678)',
  password: 'كلمة المرور 8 أحرف على الأقل وتحتوي على حرف كبير وحرف صغير ورقم'
};
const pwOk = v => typeof v === 'string' && v.length >= 8 && v.length <= 100 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v);
const emailOk = v => typeof v === 'string' && v.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
const phoneOk = v => typeof v === 'string' && /^(\+?20|0)?1[0125]\d{8}$/.test(v.replace(/[\s-]/g, ''));
const text = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;
class HttpError extends Error { constructor(status, msg, field, extra) { super(msg); this.status = status; this.field = field; this.extra = extra || null; } }
const bad = (msg, field) => new HttpError(400, msg, field);

function cairoNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: p.year + '-' + p.month + '-' + p.day, hour: +p.hour, wall: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) };
}
const wall = (date, hour) => Date.parse(date + 'T' + pad(hour) + ':00:00Z');
const validDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;

const hits = new Map();
function limited(key, max, ms) {
  const t = now(); let h = hits.get(key);
  if (!h || h.reset < t) { h = { n: 0, reset: t + ms }; hits.set(key, h); }
  if (++h.n > max) return Math.ceil((h.reset - t) / 1000);
  return 0;
}
setInterval(() => { const t = now(); for (const [k, v] of hits) if (v.reset < t) hits.delete(k); db.run('DELETE FROM sessions WHERE expires_at<?', [t]).catch(e => console.error('[جلسات]', e.message)); }, 600000).unref();
const ipOf = req => (TRUST_PROXY && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || 'x';

function send(res, status, obj, headers) { const b = JSON.stringify(obj); res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {})); res.end(b); }
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'نوع الطلب غير مدعوم'));
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { req.removeAllListeners('data'); req.pause(); reject(new HttpError(413, 'حجم الملف كبير — الحد الأقصى ' + Math.round(limit / 1024) + ' كيلوبايت. صغّر الصورة وحاول تاني')); } else chunks.push(c); });
    req.on('end', () => { try { const o = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); resolve(o && typeof o === 'object' && !Array.isArray(o) ? o : {}); } catch (e) { reject(bad('بيانات غير صالحة')); } });
    req.on('error', reject);
  });
}
function cookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
async function sessionUser(req) {
  const t = cookies(req).sid; if (!t || !/^[a-f0-9]{64}$/.test(t)) return null;
  return await db.one("SELECT u.id,u.name,u.email,u.phone,u.role,u.email_verified FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.status='active'", [sha(t), now()]);
}
async function startSession(res, userId) {
  const t = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)', [sha(t), userId, now() + SESSION_MS]);
  return 'sid=' + t + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + SESSION_MS / 1000 + (SECURE_COOKIE ? '; Secure' : '');
}
const pubUser = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, emailVerified: u.email_verified === undefined ? true : !!u.email_verified });
const needRole = (u, ...roles) => { if (!u) throw new HttpError(401, 'يجب تسجيل الدخول أولًا'); if (!roles.includes(u.role)) throw new HttpError(403, 'ليست لديك صلاحية للوصول'); };

function stadiumOut(r) {
  const images = JSON.parse(r.images);
  return { id: r.id, name: r.name, location: r.location, locationAr: r.location_ar, type: r.type, typeLabel: r.type_label, players: r.players, price: r.price, rating: r.rating,
    features: JSON.parse(r.features), image: images[0] || 'images/placeholder.svg', images, bookable: !!r.bookable, published: !!r.published, open: r.open_hour, close: r.close_hour,
    surface: r.surface, size: r.size, desc: r.description, lat: r.lat == null ? null : r.lat, lng: r.lng == null ? null : r.lng };
}
const bookingOut = r => ({ id: r.id, verifyCode: r.verify_code || null, userId: r.user_id, stadiumId: r.stadium_id, stadiumName: r.stadium_name, date: r.date, hour: r.hour, duration: r.duration, price: r.price, name: r.name, phone: r.phone, notes: r.notes, status: r.status, createdAt: r.created_at, cancelledBy: r.cancelled_by || null, cancelReason: r.cancel_reason || '',
  paymentStatus: r.payment_status || null, holdExpiresAt: r.status === 'pending_payment' ? (r.hold_expires_at || null) : null, payUrl: r.status === 'pending_payment' ? pay.checkoutPage(r.id) : undefined,
  payMethod: r.pay_method || null, manualStatus: r.manual_status || null, refundAmount: r.refund_amount || 0, refundStatus: r.refund_status || 'none', cancelReason: r.cancel_reason || '' });
const BOOKING_SQL = 'SELECT b.*, s.name AS stadium_name, (SELECT p.status FROM payments p WHERE p.booking_id=b.id ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS payment_status, (SELECT m.status FROM manual_payments m WHERE m.booking_id=b.id) AS manual_status FROM bookings b JOIN stadiums s ON s.id=b.stadium_id';

/* ---------- نقاط الثقة ----------
   سجل دائم (trust_events) يمنح النقاط لحظة تأكيد الحجز، فلا يضيع ما كسبه اللاعب إذا ألغى صاحب الملعب الحجز لاحقًا.
   +6 لكل حجز مؤكد بدون دفع، +10 لكل حجز أكّده صاحب الملعب بعد استلام الدفع، +4 إضافية لكل حجز مؤكد انتهى موعده،
   و-8 إذا ألغى اللاعب حجزًا كان مؤكدًا. البداية 50 والسقف 100. الحجز «بانتظار الدفع» لا يمنح شيئًا.
   syncTrust يزامن السجل مع الحجوزات الحالية (يعمل مرة واحدة لكل حجز، وINSERT OR IGNORE يمنع التكرار)،
   فيشمل أيضًا الحجوزات القديمة الموجودة في قاعدة البيانات قبل إضافة الميزة. */
const TRUST = { base: 50, paid: 10, free: 6, kept: 4, cancel: 8, max: 100 };
const TRUST_LEVELS = [[95, 'ثقة ممتازة'], [85, 'ثقة عالية'], [70, 'ثقة جيدة'], [50, 'ثقة متوسطة'], [0, 'ثقة منخفضة']];
const TRUST_BOOKING_SQL = `SELECT b.id, b.status, b.cancelled_by, b.date, b.hour,
    (SELECT m.status FROM manual_payments m WHERE m.booking_id=b.id) AS manual_status,
    (SELECT p.status FROM payments p WHERE p.booking_id=b.id ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS payment_status
  FROM bookings b WHERE b.user_id=?`;

async function syncTrust(userId) {
  for (const r of await db.q(TRUST_BOOKING_SQL, [userId])) {
    if (r.status === 'confirmed') {
      const paid = r.manual_status === 'paid' || r.payment_status === 'paid';
      await db.run('INSERT IGNORE INTO trust_events(user_id,booking_id,kind,delta,created_at) VALUES(?,?,?,?,?)', [userId, r.id, paid ? 'confirm_paid' : 'confirm_free', paid ? TRUST.paid : TRUST.free, now()]);
    } else if (r.status === 'cancelled' && r.cancelled_by === 'user' && await db.one("SELECT 1 x FROM trust_events WHERE booking_id=? AND kind IN('confirm_paid','confirm_free')", [r.id])) {
      await db.run('INSERT IGNORE INTO trust_events(user_id,booking_id,kind,delta,created_at) VALUES(?,?,?,?,?)', [userId, r.id, 'cancel', -TRUST.cancel, now()]);   // إلغاء اللاعب لحجز كان مؤكدًا فقط
    }
  }
}

async function trustOf(userId) {
  await syncTrust(userId);
  const sum = Number((await db.one('SELECT COALESCE(SUM(delta),0) AS s FROM trust_events WHERE user_id=?', [userId])).s) || 0;
  const t = cairoNow().wall, confirmed = await db.q("SELECT date, hour FROM bookings WHERE user_id=? AND status='confirmed'", [userId]);
  const kept = confirmed.filter(b => wall(b.date, b.hour) < t).length;   // موعد مضى والحجز ما زال مؤكدًا
  const score = Math.max(0, Math.min(TRUST.max, TRUST.base + sum + kept * TRUST.kept));
  const counts = { paid: 0, free: 0, kept, cancelled: 0 };
  for (const e of await db.q('SELECT kind, COUNT(*) AS c FROM trust_events WHERE user_id=? GROUP BY kind', [userId])) {
    if (e.kind === 'confirm_paid') counts.paid = e.c; else if (e.kind === 'confirm_free') counts.free = e.c; else if (e.kind === 'cancel') counts.cancelled = e.c;
  }
  return { score, max: TRUST.max, level: TRUST_LEVELS.find(([min]) => score >= min)[1], counts };
}

async function trustScores(ids) {
  const uniq = [...new Set((ids || []).filter(x => Number.isInteger(x)))];
  const out = {};
  for (const id of uniq) out[id] = await trustOf(id);
  return out;
}

/* ---------- تنظيف وتحقق من بيانات الملعب (يستخدمها المالك) ---------- */
function cleanStadium(b, partial) {
  const o = {};
  const has = k => b[k] !== undefined;
  if (!partial || has('name')) { if (!text(b.name, 3, 80)) throw bad('اسم الملعب من 3 إلى 80 حرفًا', 'name'); o.name = b.name.trim(); }
  if (!partial || has('address')) { if (!text(b.address, 3, 120)) throw bad('أدخل عنوان الملعب (3 إلى 120 حرفًا)', 'address'); o.location = o.location_ar = b.address.trim(); }
  if (has('type')) { if (!TYPES[b.type]) throw bad('نوع الملعب غير صحيح', 'type'); o.type = b.type; o.type_label = TYPES[b.type][0]; o.players = TYPES[b.type][1]; }
  if (has('price')) { if (!Number.isInteger(b.price) || b.price < 1 || b.price > 100000) throw bad('أدخل سعرًا صحيحًا للساعة', 'price'); o.price = b.price; }
  if (has('open') || has('close')) {
    if (!Number.isInteger(b.open) || !Number.isInteger(b.close) || b.open < 0 || b.close > 24 || b.open >= b.close) throw bad('مواعيد العمل غير صحيحة (وقت الفتح يسبق وقت الإغلاق)', 'open');
    o.open_hour = b.open; o.close_hour = b.close;
  }
  if (has('surface')) { if (typeof b.surface !== 'string' || b.surface.length > 40) throw bad('نوع الأرض طويل جدًا', 'surface'); o.surface = b.surface.trim(); }
  if (has('size')) { if (typeof b.size !== 'string' || b.size.length > 40) throw bad('المساحة طويلة جدًا', 'size'); o.size = b.size.trim(); }
  if (has('desc')) { if (typeof b.desc !== 'string' || b.desc.length > 600) throw bad('الوصف طويل جدًا (600 حرف كحد أقصى)', 'desc'); o.description = b.desc.trim(); }
  if (has('features')) {
    if (!Array.isArray(b.features) || b.features.length > 10 || b.features.some(f => !text(f, 1, 30))) throw bad('المميزات: حتى 10 عناصر، كل عنصر حتى 30 حرفًا', 'features');
    o.features = JSON.stringify(b.features.map(f => f.trim()));
  }
  if (has('lat') || has('lng')) {   // موقع اختياري: إمّا الاثنان معًا أو لا شيء
    const blank = v => v === null || v === '' || v === undefined;
    if (blank(b.lat) && blank(b.lng)) { o.lat = null; o.lng = null; }
    else {
      const la = typeof b.lat === 'string' ? Number(b.lat.trim()) : b.lat, ln = typeof b.lng === 'string' ? Number(b.lng.trim()) : b.lng;
      if (blank(b.lat) || blank(b.lng) || typeof la !== 'number' || typeof ln !== 'number' || !Number.isFinite(la) || !Number.isFinite(ln)) throw bad('أدخل خط العرض وخط الطول معًا كأرقام', 'lat');
      if (la < -90 || la > 90) throw bad('خط العرض يجب أن يكون بين -90 و 90', 'lat');
      if (ln < -180 || ln > 180) throw bad('خط الطول يجب أن يكون بين -180 و 180', 'lng');
      o.lat = Math.round(la * 1e6) / 1e6; o.lng = Math.round(ln * 1e6) / 1e6;
    }
  }
  if (has('bookable')) o.bookable = b.bookable ? 1 : 0;
  if (has('published')) o.published = b.published ? 1 : 0;
  return o;
}
async function updateStadium(id, o, ownerId) {
  const keys = Object.keys(o); if (!keys.length) return 0;
  const sql = 'UPDATE stadiums SET ' + keys.map(k => k + '=?').join(',') + ',updated_at=? WHERE id=?' + (ownerId != null ? ' AND owner_id=?' : '');
  const args = keys.map(k => o[k]).concat([now(), id]); if (ownerId != null) args.push(ownerId);
  return (await db.run(sql, args)).changes;
}
const blocksOf = async sid => (await db.q('SELECT * FROM stadium_blocks WHERE stadium_id=? AND date>=? ORDER BY date, hour_from', [sid, cairoNow().date])).map(r => ({ id: r.id, date: r.date, from: r.hour_from, to: r.hour_to, reason: r.reason }));
async function dropImage(sid, pth, ownerId) {
  const s = ownerId != null ? await db.one('SELECT * FROM stadiums WHERE id=? AND owner_id=?', [sid, ownerId]) : await db.one('SELECT * FROM stadiums WHERE id=?', [sid]);
  if (!s) throw new HttpError(404, 'الملعب غير موجود');
  const imgs = JSON.parse(s.images), i = imgs.indexOf(pth); if (i < 0) throw new HttpError(404, 'الصورة غير موجودة');
  imgs.splice(i, 1); await db.run('UPDATE stadiums SET images=?, updated_at=? WHERE id=?', [JSON.stringify(imgs), now(), s.id]);
  if (/^uploads\/[a-f0-9]+\.(jpg|png|webp)$/.test(pth)) await storage.del('uploads/' + path.basename(pth));
  return ownerOut(await db.one('SELECT * FROM stadiums WHERE id=?', [s.id]));
}
/* حذف نهائي لملاعب و/أو مستخدم مع كل ما يشير إليهم، في معاملة واحدة.
   نقرأ المفاتيح الأجنبية من قاعدة البيانات نفسها فلا يبقى صف يتيم ولا يفشل الحذف بسبب جدول أُضيف لاحقًا. */
async function purgeData({ stadiumIds, userId }, tag) {
  const bookingIds = new Set();
  for (const sid of stadiumIds) for (const x of await db.q('SELECT id FROM bookings WHERE stadium_id=?', [sid])) bookingIds.add(x.id);
  if (userId != null) for (const x of await db.q('SELECT id FROM bookings WHERE user_id=?', [userId])) bookingIds.add(x.id);
  /* المفاتيح الأجنبية من information_schema نفسها فلا يبقى صف يتيم ولا يفشل الحذف بسبب جدول أُضيف لاحقًا */
  const tables = new Set((await db.q('SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()')).map(r => r.t));
  const fromDb = (await db.q(`SELECT TABLE_NAME tbl, COLUMN_NAME col, REFERENCED_TABLE_NAME ref FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`));
  /* خريطة العلاقات الثابتة: تُستخدم لو القاعدة اتعملت بدون مفاتيح أجنبية (DB_NO_FK=1) */
  const FK_MAP = [
    ['manual_payments', 'booking_id', 'bookings'], ['payments', 'booking_id', 'bookings'], ['booking_slots', 'booking_id', 'bookings'], ['trust_events', 'booking_id', 'bookings'],
    ['sessions', 'user_id', 'users'], ['auth_tokens', 'user_id', 'users'], ['notifications', 'user_id', 'users'],
    ['chat_threads', 'player_id', 'users'], ['chat_threads', 'owner_id', 'users'], ['stadiums', 'owner_id', 'users'], ['owner_codes', 'used_by', 'users'],
    ['stadium_blocks', 'stadium_id', 'stadiums'], ['chat_threads', 'stadium_id', 'stadiums']
  ].map(([tbl, col, ref]) => ({ tbl, col, ref }));
  const seen = new Set(fromDb.map(f => f.tbl + '.' + f.col));
  const fks = fromDb.concat(FK_MAP.filter(f => !seen.has(f.tbl + '.' + f.col) && tables.has(f.tbl)))
    .filter(f => !['users', 'bookings', 'stadiums'].includes(f.tbl) && tables.has(f.tbl));
  const removed = {}, count = (tbl, n) => { if (n) removed[tbl] = (removed[tbl] || 0) + n; };
  const images = [];
  for (const sid of stadiumIds) { const r = await db.one('SELECT images FROM stadiums WHERE id=?', [sid]); try { images.push(...JSON.parse((r && r.images) || '[]')); } catch (e) {} }
  const del = async (tbl, col, v) => count(tbl, (await db.run('DELETE FROM `' + tbl + '` WHERE `' + col + '` = ?', [v])).changes);
  const payIds = new Set();
  if (tables.has('payments')) for (const id of bookingIds) for (const x of await db.q('SELECT id FROM payments WHERE booking_id=?', [id])) payIds.add(x.id);
  await db.tx(async (t) => {
    if (tables.has('payment_events')) for (const pid of payIds) count('payment_events', (await t.run('DELETE FROM payment_events WHERE payment_id=?', [pid])).changes);   // سجل أحداث الدفع لا يحمل مفتاحًا أجنبيًا
    if (tables.has('trust_events')) for (const id of bookingIds) count('trust_events', (await t.run('DELETE FROM trust_events WHERE booking_id=?', [id])).changes);
    for (const fk of fks.filter(f => f.ref === 'bookings')) for (const id of bookingIds) count(fk.tbl, (await t.run('DELETE FROM `' + fk.tbl + '` WHERE `' + fk.col + '` = ?', [id])).changes);
    for (const sid of stadiumIds) await t.run('DELETE FROM booking_slots WHERE stadium_id=?', [sid]);
    for (const id of bookingIds) await t.run('DELETE FROM bookings WHERE id=?', [id]);
    for (const sid of stadiumIds) {
      for (const fk of fks.filter(f => f.ref === 'stadiums')) count(fk.tbl, (await t.run('DELETE FROM `' + fk.tbl + '` WHERE `' + fk.col + '` = ?', [sid])).changes);
      await t.run('DELETE FROM stadiums WHERE id=?', [sid]);
    }
    if (userId != null) {
      if (tables.has('chat_messages') && tables.has('chat_threads'))
        for (const th of await t.q('SELECT id FROM chat_threads WHERE player_id=? OR owner_id=?', [userId, userId])) await t.run('DELETE FROM chat_messages WHERE thread_id=?', [th.id]);
      for (const fk of fks.filter(f => f.ref === 'users')) {
        if (fk.tbl === 'owner_codes' && fk.col === 'used_by') await t.run('UPDATE owner_codes SET used_by=NULL WHERE used_by=?', [userId]);   // الكود يبقى سجلًا بدون صاحبه
        else count(fk.tbl, (await t.run('DELETE FROM `' + fk.tbl + '` WHERE `' + fk.col + '` = ?', [userId])).changes);
      }
      await t.run('DELETE FROM users WHERE id=?', [userId]);
    }
  }).catch(e => {
    if (e instanceof HttpError) throw e;
    console.error(tag + ' فشل الحذف:', e);
    const why = String((e && e.message) || e);
    throw new HttpError(/foreign key|constraint|Cannot delete/i.test(why) ? 409 : 500, 'تعذّر الحذف: ' + why + ' (لم يُحذف شيء)');
  });
  for (const pth of images) if (/^uploads\/[a-f0-9]+\.(jpg|png|webp)$/.test(String(pth))) await storage.del('uploads/' + path.basename(String(pth)));
  return { bookings: bookingIds.size, removed };
}

/* ===== ترقيم الصفحات (لوحة التحكم) =====
   كل جدول له صفحته المستقلة: p_<اسم الجدول>=رقم الصفحة، وsize=حجم الصفحة (12 افتراضيًا).
   طلب من غير أي p_* (نسخ قديمة أو اختبارات) يرجّع كل الصفوف كما كان قبل الترقيم. */
const PAGE_SIZE = 12;
function pageOf(url, key) {
  const raw = url.searchParams.get('p_' + key);
  if (raw == null || raw === '') return null;
  const page = Math.max(1, Math.min(1000000, parseInt(raw, 10) || 1));
  const sr = parseInt(url.searchParams.get('size'), 10);
  const size = Number.isInteger(sr) && sr > 0 && sr <= 200 ? sr : PAGE_SIZE;
  return { page, size, offset: (page - 1) * size };
}
function pageMeta(total, pg) {
  if (!pg) return { page: 1, size: total || PAGE_SIZE, total, pages: 1 };
  return { page: pg.page, size: pg.size, total, pages: Math.max(1, Math.ceil(total / pg.size)) };
}
async function sqlPage(url, key, countSql, rowsSql, mapFn) {
  const pg = pageOf(url, key), total = (await db.one(countSql)).n;
  const rows = pg ? await db.q(rowsSql + ' LIMIT ' + pg.size + ' OFFSET ' + pg.offset) : await db.q(rowsSql);
  const out = [];
  for (const r of rows) out.push(mapFn ? await mapFn(r) : r);
  return { rows: out, meta: pageMeta(total, pg) };
}

const ownerOut = r => Object.assign(stadiumOut(r), manual.cfgOut(r));   // ما يراه المالك/المسؤول فقط (يتضمن أرقام الدفع)
const newStadiumId = () => 's' + crypto.randomBytes(5).toString('hex');

/* ---------- رمز التحقق الخاص بكل حجز ----------
   ستة أحرف بلا حروف/أرقام متشابهة (بدون 0 و1 وO وI) ليقرأها صاحب الملعب ويكتبها بسهولة إن لم يعمل المسح. */
const CODE_ALPHA = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const genVerifyCode = () => { let s = ''; for (let i = 0; i < 6; i++) s += CODE_ALPHA[crypto.randomInt(CODE_ALPHA.length)]; return s; };
async function newVerifyCode() {
  for (let i = 0; i < 30; i++) { const c = genVerifyCode(); if (!(await db.one('SELECT 1 x FROM bookings WHERE verify_code=?', [c]))) return c; }
  throw new Error('تعذّر توليد رمز تحقق فريد');
}

/* ---------- أكواد أصحاب الملاعب ---------- */
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function genCode() { let s = ''; for (let i = 0; i < 12; i++) s += ALPHA[crypto.randomInt(ALPHA.length)]; return { plain: 'OWN-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8), hash: sha('OWN' + s), hint: s.slice(8) }; }
async function createCode(adminId, label, days, replaces, conn) {   // conn: اتصال معاملة لو الاستدعاء جوّه db.tx
  const x = conn || db, c = genCode(), t = now();
  const id = (await x.run('INSERT INTO owner_codes(code_hash,hint,label,status,expires_at,created_by,created_at) VALUES(?,?,?,?,?,?,?)', [c.hash, c.hint, label, 'active', t + days * 86400000, adminId, t])).insertId;
  if (replaces) await x.run('UPDATE owner_codes SET replaced_by=? WHERE id=?', [id, replaces]);
  return { id, code: c.plain, expiresAt: t + days * 86400000 };
}
const codeState = r => r.status === 'active' && r.expires_at <= now() ? 'expired' : r.status;

/* ---------- الدفع (Paymob) — مفعّل فقط عند PAYMENTS_ENABLED=1 ---------- */
let manual;
async function paymobGuard(bk) {   // Paymob لا يُستخدم إن أوقفه صاحب الملعب أو إن أُرسل تحويل يدوي لهذا الحجز؛ وعند اختياره يُلغى أي تحويل يدوي لم يُرسَل
  const st = await db.one('SELECT paymob_on FROM stadiums WHERE id=?', [bk.stadium_id]);
  if (st && st.paymob_on === 0) throw new HttpError(409, 'الدفع بالبطاقة غير متاح لهذا الملعب');
  const mp = await db.one('SELECT * FROM manual_payments WHERE booking_id=?', [bk.id]);
  if (mp && mp.status === 'submitted') throw new HttpError(409, 'أُرسل تحويل يدوي لهذا الحجز وهو بانتظار تأكيد المالك');
  if (mp && mp.status === 'awaiting') await db.run("UPDATE manual_payments SET status='cancelled', updated_at=? WHERE id=?", [now(), mp.id]);
  await db.run("UPDATE bookings SET pay_method='paymob' WHERE id=?", [bk.id]);
}
/* الإشعارات والمحادثات: يُنشآن قبل وحدتي الدفع حتى يقدروا يبعثوا إشعارات */
const notify = require('./notify')({ db, now, mail, cairoNow, wall, appUrl: appBase });
const chat = require('./chat')({ db, now, HttpError, bad, send, readBody, needRole, limited });
const pay = require('./payments')({ db, now, HttpError, bad, send, readBody, needRole, limited, cairoNow, wall, BOOKING_SQL, bookingOut, stadiumOut, checkoutGuard: paymobGuard, notify, appUrl: appBase });
manual = require('./manual')({ db, now, HttpError, bad, send, readBody, needRole, limited, cairoNow, wall, BOOKING_SQL, bookingOut, stadiumOut, pay, DATA, notify, storage, appUrl: appBase });

/* ---------- رموز التحقق: تأكيد البريد، استعادة كلمة المرور، ورمز الهاتف ----------
   نخزّن تجزئة الرمز فقط (SHA-256) مثل جلسات الدخول، ولكل نوع رمز واحد صالح في الوقت نفسه. */
const TOKEN_MS = { verify: 24 * 3600 * 1000, reset: 30 * 60 * 1000, otp: 10 * 60 * 1000 };
const newToken = kind => kind === 'otp' ? String(crypto.randomInt(100000, 1000000)) : crypto.randomBytes(32).toString('base64url');
const tokenHash = (kind, plain) => sha(kind + ':' + plain);
async function issueToken(userId, kind, via) {
  const plain = newToken(kind), exp = now() + TOKEN_MS[kind];
  await db.run('DELETE FROM auth_tokens WHERE user_id=? AND kind=? AND used_at IS NULL', [userId, kind]);   // رمز واحد صالح لكل نوع
  await db.run('INSERT INTO auth_tokens(user_id,kind,via,token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?)', [userId, kind, via || null, tokenHash(kind, plain), exp, now()]);
  return { token: plain, expiresAt: exp };
}
async function findToken(plain, kind) {   // صالح = غير مستخدم ولم ينتهِ
  if (!plain || typeof plain !== 'string' || plain.length > 200) return null;
  return await db.one('SELECT * FROM auth_tokens WHERE token_hash=? AND kind=? AND used_at IS NULL AND expires_at>?', [tokenHash(kind, plain), kind, now()]);
}
const useToken = async id => (await db.run('UPDATE auth_tokens SET used_at=? WHERE id=? AND used_at IS NULL', [now(), id])).changes === 1;
const phoneKey = v => { let d = String(v || '').replace(/\D/g, ''); if (d.startsWith('0020')) d = d.slice(4); if (d.startsWith('20') && d.length === 12) d = '0' + d.slice(2); if (d.length === 10 && d.startsWith('1')) d = '0' + d; return d; };
const findByPhone = async v => { const k = phoneKey(v); return (await db.q("SELECT id,name,email,phone,email_verified FROM users WHERE phone<>'' AND status='active'")).find(u => phoneKey(u.phone) === k) || null; };
function baseUrl(req) {   // رابط الموقع كما يراه العميل (لروابط البريد)
  const env = (process.env.APP_URL || '').trim().replace(/\/+$/, ''), dom = (process.env.RAILWAY_PUBLIC_DOMAIN || '').trim();
  if (env && !/localhost|127\.0\.0\.1/.test(env)) return env;
  if (dom) return 'https://' + dom;
  if (env) return env;
  const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
  return ((TRUST_PROXY && req.headers['x-forwarded-proto']) || 'http') + '://' + host;
}
async function sendVerifyEmail(u, req) {
  const { token } = await issueToken(u.id, 'verify', 'email'), link = baseUrl(req) + '/verify-email/' + token;
  return mail.send(Object.assign({ to: u.email }, mail.templates.verify({ name: u.name, link, hours: TOKEN_MS.verify / 3600000 })));
}
async function sendResetEmail(u, req) {
  const { token } = await issueToken(u.id, 'reset', 'email'), link = baseUrl(req) + '/reset/' + token;
  return mail.send(Object.assign({ to: u.email }, mail.templates.reset({ name: u.name, link, minutes: TOKEN_MS.reset / 60000 })));
}
const fire = (p, what) => Promise.resolve(p).catch(e => console.error('[' + what + '] ' + (e && e.message || e)));

/* ---------- المسارات ---------- */
async function api(req, res, url) {
  const m = req.method, p = url.pathname, user = await sessionUser(req), ip = ipOf(req);
  await manual.expireHolds(); await pay.expireStale();   // تحرير مواعيد الحجوزات التي انتهت مهلة دفعها
  if (m !== 'GET' && p !== '/api/payments/paymob/webhook') {   // حماية CSRF: Origin مطابق + JSON فقط (والكوكي SameSite=Lax) — الـ webhook محمي بتوقيع HMAC بدل ذلك
    const o = req.headers.origin; if (o) { let h; try { h = new URL(o).host; } catch (e) { h = ''; } if (h !== req.headers.host) throw new HttpError(403, 'طلب غير مسموح'); }
  }
  let mm;
  if (p.startsWith('/api/payments/')) { if (await manual.route(req, res, url, user)) return; return pay.route(req, res, url, user); }
  /* عام */
  if (m === 'GET' && p === '/api/me') return send(res, 200, { user: user ? Object.assign(pubUser(user), { trust: (await trustScores([user.id]))[user.id], notifUnread: await notify.unread(user.id), chatUnread: await chat.totalUnread(user) }) : null });
  if (m === 'GET' && p === '/api/stadiums') return send(res, 200, { stadiums: (await db.q('SELECT * FROM stadiums WHERE ' + pub() + ' ORDER BY created_at, name')).map(stadiumOut) });
  if (m === 'GET' && p === '/api/slots') {
    const today = cairoNow().date;
    const out = (await db.q('SELECT bs.stadium_id s, bs.date d, bs.hour h FROM booking_slots bs JOIN stadiums st ON st.id=bs.stadium_id WHERE ' + pub('st') + ' AND bs.date>=?', [today])).map(r => [r.s, r.d, r.h]);
    for (const b of await db.q('SELECT b.stadium_id s, b.date d, b.hour_from f, b.hour_to t FROM stadium_blocks b JOIN stadiums st ON st.id=b.stadium_id WHERE ' + pub('st') + ' AND b.date>=?', [today]))
      for (let h = b.f; h < b.t; h++) out.push([b.s, b.d, h]);   // الفترات المغلقة من المالك تظهر كمواعيد غير متاحة
    return send(res, 200, { slots: out });
  }
  if (m === 'GET' && p === '/api/stats') {
    const c = async (q, p) => (await db.one(q, p)).c;
    return send(res, 200, { stadiums: await c('SELECT COUNT(*) c FROM stadiums WHERE ' + pub()), bookings: await c("SELECT COUNT(*) c FROM bookings WHERE status='confirmed'"), players: await c("SELECT COUNT(*) c FROM users WHERE role='user' AND email<>?", [GUEST_EMAIL]) });
  }
  /* التحقق من رمز الحجز (QR): عام بلا تسجيل دخول، ويعرض بيانات الموعد فقط بلا اسم أو هاتف.
     يفتحه صاحب الملعب بكاميرا الموبايل عند مسح رمز اللاعب. */
  if (m === 'GET' && (mm = p.match(/^\/api\/verify\/([A-Za-z0-9-]{4,20})$/))) {
    if (limited('verify:' + ip, 60, 600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const key = mm[1].toUpperCase(), byRef = /^BK-[A-F0-9]{8}$/.test(key);
    const b = await db.one('SELECT b.id, b.verify_code, b.date, b.hour, b.duration, b.price, b.status, s.name AS stadium_name, s.location, s.location_ar FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE ' + (byRef ? 'b.id=?' : 'b.verify_code=?'), [key]);
    if (!b) throw new HttpError(404, 'لا يوجد حجز بهذا الرمز');
    const n = cairoNow();
    return send(res, 200, { booking: { id: b.id, verifyCode: b.verify_code, date: b.date, hour: b.hour, duration: b.duration, price: b.price, status: b.status,
      stadiumName: b.stadium_name, location: b.location_ar || b.location, upcoming: b.status === 'confirmed' && wall(b.date, b.hour) > n.wall } });
  }
  if (m === 'POST' && p === '/api/contact') {
    if (limited('contact:' + ip, 5, 600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const b = await readBody(req, 20000);
    if (!text(b.name, 3, 80)) throw bad(MSG.required, 'name'); if (!emailOk(b.email)) throw bad(MSG.email, 'email');
    if (!text(b.subject, 3, 120)) throw bad(MSG.required, 'subject'); if (!text(b.message, 10, 2000)) throw bad('الرسالة من 10 إلى 2000 حرف', 'message');
    await db.run('INSERT INTO messages(name,email,subject,message,created_at) VALUES(?,?,?,?,?)', [b.name.trim(), b.email.trim(), b.subject.trim(), b.message.trim(), now()]);
    return send(res, 201, { ok: true });
  }
  /* الحسابات */
  if (m === 'POST' && p === '/api/register') {
    if (limited('reg:' + ip, 20, 3600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const b = await readBody(req, 20000);   // الدور دائمًا "user" مهما أُرسل
    if (!text(b.name, 3, 80)) throw bad(MSG.required, 'name'); if (!emailOk(b.email)) throw bad(MSG.email, 'email');
    if (!phoneOk(b.phone)) throw bad(MSG.phone, 'phone'); if (!pwOk(b.password)) throw bad(MSG.password, 'password');
    const h = await hashPw(b.password), email = b.email.trim().toLowerCase();
    try {
      const id = (await db.run("INSERT INTO users(name,email,phone,role,pass_hash,created_at,email_verified) VALUES(?,?,?,'user',?,?,0)", [b.name.trim(), email, b.phone.trim(), h, now()])).insertId;
      fire(sendVerifyEmail({ id, name: b.name.trim(), email }, req), 'تحقق البريد');   // رسالة الترحيب والتأكيد
      /* لا نفتح جلسة هنا: الحساب لازم يأكد بريده الأول (تأكيد البريد شرط للدخول) */
      return send(res, 201, { user: pubUser({ id, name: b.name.trim(), email, phone: b.phone.trim(), role: 'user', email_verified: 0 }), needsVerification: true,
        message: 'تم إنشاء الحساب. بعتنالك لينك تأكيد على بريدك — لازم تضغط عليه قبل ما تسجّل الدخول.' });
    } catch (e) { if (e.code === 'ER_DUP_ENTRY' || /UNIQUE|DUP/i.test(e.message)) throw new HttpError(409, 'هذا البريد الإلكتروني مسجّل بالفعل', 'email'); throw e; }
  }
  if (m === 'POST' && p === '/api/login') {
    const b = await readBody(req, 5000), email = String(b.email || '').trim().toLowerCase();
    if (limited('login:' + ip, 30, 900000) || limited('loginE:' + email, 10, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد بضع دقائق');
    const u = typeof b.password === 'string' ? await db.one('SELECT * FROM users WHERE email=?', [email]) : null;
    const okPw = await checkPw(String(b.password || ''), u ? u.pass_hash : DUMMY_HASH);
    if (!u || !okPw) throw new HttpError(401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
    if (u.status !== 'active') throw new HttpError(403, 'تم إيقاف هذا الحساب، تواصل مع إدارة المنصة');
    /* تأكيد البريد شرط للدخول — لا تصل هذه الرسالة إلا بكلمة مرور صحيحة */
    if (!u.email_verified) throw new HttpError(403, 'لازم تأكد بريدك الأول. بعتنالك لينك تأكيد على بريدك الإلكتروني — اضغط عليه وبعدها سجّل الدخول. لو مش لاقيه، ابعت رسالة جديدة من هنا.', 'email', { needVerify: true, email: u.email });
    if (b.portal === 'owner' && u.role !== 'owner') throw new HttpError(403, 'هذا الحساب ليس حساب صاحب ملعب');
    return send(res, 200, { user: pubUser(u) }, { 'Set-Cookie': await startSession(res, u.id) });
  }
  /* ---------- الدخول بحساب جوجل (ID token) ---------- */
  if (m === 'POST' && p === '/api/auth/google') {
    if (!google.configured()) throw new HttpError(503, 'الدخول بحساب جوجل غير مفعّل على هذا الموقع');
    if (limited('glogin:' + ip, 30, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد بضع دقائق');
    const b = await readBody(req, 8000);
    const v = await google.verify(b.credential);
    if (!v.ok) {
      console.error('[جوجل] رمز دخول مرفوض (' + v.error + ')' + (v.message ? ' — ' + v.message : ''));
      if (v.error === 'unverified') throw new HttpError(403, 'بريد حساب جوجل غير مؤكد، لا يمكن استخدامه للدخول');
      if (v.error === 'network') throw new HttpError(502, 'تعذّر الوصول إلى جوجل للتحقق من الحساب، حاول تاني');
      throw new HttpError(401, 'تعذّر التحقق من حساب جوجل، حاول تاني');
    }
    let u = await db.one('SELECT * FROM users WHERE email=?', [v.email]), created = false;
    if (u) {
      if (u.status !== 'active') throw new HttpError(403, 'تم إيقاف هذا الحساب، تواصل مع إدارة المنصة');
      /* حسابات المسؤول وأصحاب الملاعب لا يدخلها جوجل إلا لو بريدها مؤكد أصلًا */
      if ((u.role === 'admin' || u.role === 'owner') && !u.email_verified)
        throw new HttpError(403, 'هذا الحساب مهم ولسه بريده غير مؤكد. سجّل بكلمة المرور الأول، وبعدين تقدر تدخل بجوجل.');
      if (!u.email_verified) await db.run('UPDATE users SET email_verified=1 WHERE id=?', [u.id]);
    } else {
      /* حساب لاعب جديد: كلمة مرور عشوائية غير قابلة للاستخدام، والبريد مؤكد لأن جوجل أكده */
      const h = await hashPw(crypto.randomBytes(32).toString('hex'));
      const id = (await db.run("INSERT INTO users(name,email,phone,role,pass_hash,created_at,email_verified) VALUES(?,?,'','user',?,?,1)", [v.name || v.email.split('@')[0], v.email, h, now()])).insertId;
      u = await db.one('SELECT * FROM users WHERE id=?', [id]);
      created = true;
    }
    return send(res, 200, { user: pubUser(u), created }, { 'Set-Cookie': await startSession(res, u.id) });
  }
  if (m === 'POST' && p === '/api/logout') {
    const t = cookies(req).sid; if (t) await db.run('DELETE FROM sessions WHERE token_hash=?', [sha(t)]);
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }
  /* ---------- تأكيد البريد الإلكتروني ---------- */
  if (m === 'GET' && p === '/api/auth/config') return send(res, 200, { email: mail.configured(), sms: sms.configured(), google: google.configured(), googleClientId: google.configured() ? google.clientId() : '' });
  if (m === 'POST' && p === '/api/auth/verify-email') {
    if (limited('vmail:' + ip, 30, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const b = await readBody(req, 2000), row = await findToken(b.token, 'verify');
    if (!row) throw new HttpError(400, 'رابط التأكيد غير صالح أو انتهت صلاحيته. اطلب رسالة جديدة من صفحة حسابك.');
    if (!(await useToken(row.id))) throw new HttpError(400, 'تم استخدام رابط التأكيد بالفعل.');
    await db.run('UPDATE users SET email_verified=1 WHERE id=?', [row.user_id]);
    const u = await db.one('SELECT id,name,email,phone,role,email_verified,status FROM users WHERE id=?', [row.user_id]);
    const active = !!(u && u.status === 'active');
    return send(res, 200, { ok: true, loggedIn: active, user: u ? pubUser(u) : null }, active ? { 'Set-Cookie': await startSession(res, u.id) } : {});
  }
  if (m === 'POST' && p === '/api/auth/verify-email/resend') {
    let row;
    if (user) {   // من داخل حسابه (شريط «البريد غير مؤكد»)
      if (limited('vresend:' + user.id, 5, 3600000)) throw new HttpError(429, 'محاولات كثيرة، جرّب بعد قليل');
      row = await db.one('SELECT id,name,email,email_verified FROM users WHERE id=?', [user.id]);
    } else {      // من صفحة الدخول: كلمة المرور الصحيحة مطلوبة، فلا تُكشف الحسابات
      const b = await readBody(req, 5000), email = String(b.email || '').trim().toLowerCase();
      if (limited('vresendIp:' + ip, 10, 900000) || limited('vresendE:' + email, 5, 900000)) throw new HttpError(429, 'محاولات كثيرة، جرّب بعد قليل');
      const u = typeof b.password === 'string' && email ? await db.one('SELECT id,name,email,email_verified,pass_hash,status FROM users WHERE email=?', [email]) : null;
      const okPw = await checkPw(String(b.password || ''), u ? u.pass_hash : DUMMY_HASH);
      if (!u || !okPw) throw new HttpError(401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
      if (u.status !== 'active') throw new HttpError(403, 'تم إيقاف هذا الحساب، تواصل مع إدارة المنصة');
      row = u;
    }
    if (!row) throw new HttpError(401, 'يجب تسجيل الدخول أولًا');
    if (row.email_verified) return send(res, 200, { ok: true, verified: true });
    const out = await sendVerifyEmail(row, req);
    return send(res, 200, { ok: true, verified: false, sent: !out.skipped, email: row.email });
  }

  /* ---------- استعادة كلمة المرور (بريد أو موبايل) — الرد دائمًا محايد ---------- */
  if (m === 'POST' && p === '/api/auth/forgot') {
    if (limited('forgot:' + ip, 20, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const b = await readBody(req, 2000), id = String(b.id || b.email || b.phone || '').trim();
    if (!id) throw bad('اكتب بريدك الإلكتروني أو رقم موبايلك', 'id');
    if (limited('forgotId:' + id.toLowerCase(), 5, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const byMail = emailOk(id), byPhone = phoneOk(id);
    if (!byMail && !byPhone) throw bad('اكتب بريدًا إلكترونيًا صحيحًا أو رقم موبايل مصري', 'id');
    const u = byMail ? await db.one("SELECT id,name,email,phone,email_verified FROM users WHERE email=? AND status='active'", [id.toLowerCase()]) : await findByPhone(id);
    if (u) {
      if (byMail) fire(sendResetEmail(u, req), 'استعادة كلمة المرور');
      else if (sms.configured()) {
        const { token } = await issueToken(u.id, 'otp', 'sms');
        fire(sms.send({ to: u.phone, text: 'كود استعادة كلمة المرور في 3ALM ELSHABAB: ' + token + '\nصالح 10 دقائق. لو مش أنت اللي طلبت، تجاهل الرسالة.' }), 'SMS');
      }
    }
    return send(res, 200, { ok: true, message: 'لو كان هذا الحساب مسجلًا عندنا، بعتنالك خطوات استعادة كلمة المرور. راجع بريدك الإلكتروني، أو رسائل الموبايل لو كنت كتبت رقمك.' });
  }
  if (m === 'POST' && p === '/api/auth/otp') {
    if (limited('otp:' + ip, 12, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const b = await readBody(req, 2000), code = String(b.code || '').replace(/\D/g, '');
    if (!/^\d{6}$/.test(code)) throw bad('أدخل الكود المرسل في رسالة الموبايل (6 أرقام)', 'code');
    if (!phoneOk(String(b.phone || ''))) throw bad(MSG.phone, 'phone');
    const u = await findByPhone(b.phone);
    const row = u && await db.one("SELECT * FROM auth_tokens WHERE user_id=? AND kind='otp' AND used_at IS NULL AND expires_at>?", [u.id, now()]);
    const same = row && crypto.timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(tokenHash('otp', code)));
    if (!same) throw new HttpError(400, 'الكود غير صحيح أو انتهت صلاحيته', 'code');
    await useToken(row.id);
    return send(res, 200, { resetToken: (await issueToken(u.id, 'reset', 'sms')).token });
  }
  if (m === 'GET' && (mm = p.match(/^\/api\/auth\/reset\/([A-Za-z0-9_-]{20,90})$/))) {
    const row = await findToken(mm[1], 'reset');
    return send(res, 200, { valid: !!row, minutes: row ? Math.ceil((row.expires_at - now()) / 60000) : 0 });
  }
  if (m === 'POST' && p === '/api/auth/reset') {
    if (limited('reset:' + ip, 15, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const b = await readBody(req, 5000);
    if (!pwOk(b.password)) throw bad(MSG.password, 'password');
    const row = await findToken(String(b.token || ''), 'reset');
    if (!row) throw new HttpError(400, 'رابط استعادة كلمة المرور غير صالح أو انتهى. اطلب رابطًا جديدًا.');
    const h = await hashPw(b.password);
    await db.tx(async (t) => {
      if (!(await useToken(row.id))) throw new HttpError(400, 'تم استخدام هذا الرابط بالفعل.');
      await t.run('UPDATE users SET pass_hash=? WHERE id=?', [h, row.user_id]);
      if (row.via === 'email') await t.run('UPDATE users SET email_verified=1 WHERE id=?', [row.user_id]);   // فتح رابط من البريد يثبت ملكية البريد
      await t.run('DELETE FROM sessions WHERE user_id=?', [row.user_id]);   // كل الأجهزة تخرج، ثم يدخل بكلمة المرور الجديدة
    });
    return send(res, 200, { ok: true });
  }

  if (m === 'POST' && p === '/api/me') {
    needRole(user, 'user', 'owner', 'admin'); const b = await readBody(req, 5000);
    if (!text(b.name, 3, 80)) throw bad(MSG.required, 'name'); if (!phoneOk(b.phone)) throw bad(MSG.phone, 'phone');
    await db.run('UPDATE users SET name=?, phone=? WHERE id=?', [b.name.trim(), b.phone.trim(), user.id]);   // لا يمكن تغيير الدور من هنا
    return send(res, 200, { user: pubUser(Object.assign({}, user, { name: b.name.trim(), phone: b.phone.trim() })) });
  }
  if (m === 'POST' && p === '/api/me/password') {
    needRole(user, 'user', 'owner', 'admin'); const b = await readBody(req, 5000);
    if (limited('pw:' + user.id, 10, 900000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    if (!pwOk(b.password)) throw bad(MSG.password, 'password');
    const u = await db.one('SELECT pass_hash FROM users WHERE id=?', [user.id]);
    if (!(await checkPw(String(b.old || ''), u.pass_hash))) throw new HttpError(400, 'كلمة المرور الحالية غير صحيحة', 'old');
    await db.run('UPDATE users SET pass_hash=? WHERE id=?', [await hashPw(b.password), user.id]);
    await db.run('DELETE FROM sessions WHERE user_id=? AND token_hash<>?', [user.id, sha(cookies(req).sid)]);
    return send(res, 200, { ok: true });
  }
  /* تسجيل صاحب ملعب بكود تفعيل — كل الفحوصات هنا على الخادم */
  if (m === 'POST' && p === '/api/owner/register') {
    if (limited('own:' + ip, +process.env.OWNER_REG_LIMIT || 10, 3600000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد ساعة');
    const b = await readBody(req, 20000);
    if (!text(b.name, 3, 80)) throw bad(MSG.required, 'name'); if (!phoneOk(b.phone)) throw bad(MSG.phone, 'phone'); if (!emailOk(b.email)) throw bad(MSG.email, 'email');
    if (!pwOk(b.password)) throw bad(MSG.password, 'password');
    let st; try { st = cleanStadium({ name: b.stadiumName, address: b.address }); } catch (e) { if (e.field === 'name') e.field = 'stadiumName'; throw e; }
    const code = normCode(b.code);
    if (code.length !== 15 || !code.startsWith('OWN')) throw bad(code ? 'كود التفعيل غير صحيح' : 'كود التفعيل مطلوب', 'code');
    const h = await hashPw(b.password), email = b.email.trim().toLowerCase();
    let out;
    await db.tx(async (t) => {
      const c = await t.one('SELECT * FROM owner_codes WHERE code_hash=?', [sha(code)]);
      if (!c) throw new HttpError(400, 'كود التفعيل غير صحيح', 'code');
      if (c.status === 'used') throw new HttpError(400, 'هذا الكود مستخدم بالفعل', 'code');
      if (c.status === 'revoked') throw new HttpError(400, 'تم إلغاء هذا الكود، تواصل مع إدارة المنصة', 'code');
      if (c.expires_at <= now()) throw new HttpError(400, 'انتهت صلاحية هذا الكود، تواصل مع إدارة المنصة', 'code');
      if (await t.one('SELECT 1 x FROM users WHERE email=?', [email])) throw new HttpError(409, 'هذا البريد الإلكتروني مسجّل بالفعل', 'email');
      const uid = (await t.run("INSERT INTO users(name,email,phone,role,pass_hash,created_at) VALUES(?,?,?,'owner',?,?)", [b.name.trim(), email, b.phone.trim(), h, now()])).insertId;
      const claim = await t.run("UPDATE owner_codes SET status='used', used_by=?, used_at=? WHERE id=? AND status='active' AND expires_at>?", [uid, now(), c.id, now()]);
      if (claim.changes !== 1) throw new HttpError(400, 'هذا الكود مستخدم بالفعل', 'code');   // ضمان عدم الاستخدام المزدوج
      const sid = newStadiumId(), d = TYPES['11'];
      await t.run('INSERT INTO stadiums(id,owner_id,name,location,location_ar,type,type_label,players,price,rating,features,images,bookable,published,open_hour,close_hour,surface,size,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?,0,0,8,24,\'\',\'\',\'\',?,?)',
        [sid, uid, st.name, st.location, st.location_ar, '11', d[0], d[1], 100, '[]', '[]', now(), now()]);
      out = { id: uid, name: b.name.trim(), email, phone: b.phone.trim(), role: 'owner' };
    }).catch(e => { if (e instanceof HttpError) throw e; if (e.code === 'ER_DUP_ENTRY' || /UNIQUE|DUP/i.test(e.message)) throw new HttpError(409, 'هذا البريد الإلكتروني مسجّل بالفعل', 'email'); throw e; });
    return send(res, 201, { user: pubUser(out) }, { 'Set-Cookie': await startSession(res, out.id) });
  }
  /* الحجوزات */
  if (m === 'GET' && p === '/api/bookings/mine') { needRole(user, 'user', 'owner', 'admin'); return send(res, 200, { bookings: (await db.q(BOOKING_SQL + ' WHERE b.user_id=? ORDER BY b.date DESC, b.hour DESC', [user.id])).map(bookingOut) }); }
  if (m === 'POST' && p === '/api/bookings') {
    const b = await readBody(req, 5000);
    const guest = !user;   // زائر بدون حساب: يقدر يختار الملعب والموعد ويوصل لخطوة الدفع، والحجز يُحوَّل لحسابه بعد تسجيل الدخول
    if (!guest) needRole(user, 'user', 'owner', 'admin');
    if (limited((guest ? 'bookip:' + ip : 'book:' + user.id), 30, 600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const s = typeof b.stadiumId === 'string' ? await db.one('SELECT * FROM stadiums WHERE id=? AND ' + pub(), [b.stadiumId]) : null;
    if (!s) throw bad('الملعب غير موجود'); if (!s.bookable) throw bad('هذا الملعب غير متاح للحجز حاليًا');
    if (!validDate(b.date)) throw bad('اختر التاريخ', 'date');
    if (!Number.isInteger(b.hour) || !Number.isInteger(b.duration) || b.duration < 1 || b.duration > MAX_DURATION) throw bad('بيانات الموعد غير صحيحة');
    if (b.hour < s.open_hour || b.hour + b.duration > s.close_hour) throw bad('الموعد خارج ساعات عمل الملعب');
    const n = cairoNow(); if (wall(b.date, b.hour) <= n.wall) throw bad('لا يمكن حجز موعد في الماضي');
    if (Date.parse(b.date + 'T00:00:00Z') - Date.parse(n.date + 'T00:00:00Z') > MAX_DAYS * 86400000) throw bad('لا يمكن الحجز لأكثر من ' + MAX_DAYS + ' يومًا قادمة');
    if (!text(b.name, 3, 80)) throw bad(MSG.required, 'name'); if (!phoneOk(b.phone)) throw bad(MSG.phone, 'phone');
    if (b.notes != null && (typeof b.notes !== 'string' || b.notes.length > 300)) throw bad('الملاحظات طويلة جدًا', 'notes');
    const ownerId = guest ? await guestUserId() : user.id;
    if (!ownerId) throw new HttpError(503, 'الحجز بدون حساب غير متاح حاليًا. سجّل الدخول لإتمام الحجز');
    if (guest && !manual.payRequired(s)) throw bad('هذا الملعب لا يحتاج دفعًا إلكترونيًا. سجّل الدخول لإتمام الحجز', 'guest');
    const id = 'BK-' + crypto.randomBytes(4).toString('hex').toUpperCase(), vcode = await newVerifyCode();
    await db.tx(async (t) => {
      if (await t.one('SELECT 1 x FROM stadium_blocks WHERE stadium_id=? AND date=? AND hour_from<? AND hour_to>?', [s.id, b.date, b.hour + b.duration, b.hour])) throw new HttpError(409, 'هذا الموعد غير متاح حاليًا (مغلق من صاحب الملعب)');
      await t.run('INSERT INTO bookings(id,verify_code,user_id,stadium_id,date,hour,duration,price,name,phone,notes,status,created_at,hold_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [id, vcode, ownerId, s.id, b.date, b.hour, b.duration, s.price * b.duration, b.name.trim(), b.phone.trim(), (b.notes || '').trim(), manual.payRequired(s) ? 'pending_payment' : 'confirmed', now(), manual.payRequired(s) ? manual.initialHold(b.date, b.hour) : null]);   // مع الدفع: الموعد محجوز مؤقتًا ولا يُؤكَّد إلا بعد تحقق الدفع
      for (let k = 0; k < b.duration; k++) await t.run('INSERT INTO booking_slots(stadium_id,date,hour,booking_id) VALUES(?,?,?,?)', [s.id, b.date, b.hour + k, id]);   // المفتاح الأساسي يمنع الحجز المكرر
    }).catch(e => { if (e instanceof HttpError) throw e; if (e.code === 'ER_DUP_ENTRY' || /UNIQUE|PRIMARY|DUP/i.test(e.message)) throw new HttpError(409, 'عذرًا، تم حجز هذا الموعد للتو. اختر موعدًا آخر'); throw e; });
    const when = b.date + ' الساعة ' + b.hour + ':00';   // إشعارات: اللاعب (لو له حساب) وصاحب الملعب
    if (!guest) await notify.add({ userId: user.id, type: 'booking_created', title: 'تم إنشاء حجزك', body: 'ملعب ' + s.name + ' — ' + when, link: '/my-booking', ref: 'booking:' + id + ':created' });
    if (s.owner_id) await notify.add({ userId: s.owner_id, type: 'booking_new', title: 'حجز جديد على ملعبك', body: s.name + ' — ' + when + ' — العميل: ' + b.name.trim() + ' (' + b.phone.trim() + ')', link: '/owner-dashboard', ref: 'booking:' + id + ':new' });
    const out = bookingOut(await db.one(BOOKING_SQL + ' WHERE b.id=?', [id]));
    return send(res, 201, guest ? { booking: out, guestKey: vcode } : { booking: out });
  }
  /* حجز بدون حساب: ملخص الحجز ووسائل الدفع (أسماء فقط) لصفحة الدفع قبل تسجيل الدخول */
  if (m === 'GET' && (mm = p.match(/^\/api\/bookings\/guest\/(BK-[A-F0-9]+)$/))) {
    if (limited('gbook:' + ip, 120, 600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const row = await db.one(BOOKING_SQL + ' WHERE b.id=?', [mm[1]]), gid = await guestUserId();
    if (!row || !gid || row.user_id !== gid || !guestKeyOk(row, url.searchParams.get('k'))) throw new HttpError(404, 'الحجز غير موجود');
    const st = await db.one('SELECT * FROM stadiums WHERE id=?', [row.stadium_id]), so = st ? stadiumOut(st) : {};
    const methods = {};
    if (st && row.status === 'pending_payment') for (const k of Object.keys(manual.methodsOf(st))) methods[k] = { label: manual.METHODS[k] };
    const left = row.status === 'pending_payment' && row.hold_expires_at ? Math.max(0, row.hold_expires_at - now()) : 0;
    return send(res, 200, { booking: bookingOut(row), stadium: { id: so.id, name: so.name, location: so.location, locationAr: so.locationAr, image: so.image, price: so.price },
      methods, holdSecondsLeft: Math.ceil(left / 1000), requiresLogin: true, canPay: false, testMode: pay.testMode, mode: pay.mode });
  }
  /* بعد تسجيل الدخول: يُحوَّل الحجز الذي أُنشئ بدون حساب (ودفعاته) إلى حساب اللاعب */
  if (m === 'POST' && (mm = p.match(/^\/api\/bookings\/(BK-[A-F0-9]+)\/claim$/))) {
    needRole(user, 'user', 'owner', 'admin');
    if (limited('claim:' + ip, 30, 600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
    const b = await readBody(req, 2000);
    const row = await db.one('SELECT * FROM bookings WHERE id=?', [mm[1]]);
    if (!row) throw new HttpError(404, 'الحجز غير موجود');
    if (row.user_id === user.id) return send(res, 200, { ok: true, booking: bookingOut(row) });
    const gid = await guestUserId();
    if (!gid || row.user_id !== gid || !guestKeyOk(row, b.k)) throw new HttpError(403, 'غير مصرّح');
    await db.tx(async (t) => {
      await t.run('UPDATE bookings SET user_id=? WHERE id=? AND user_id=?', [user.id, row.id, gid]);
      await t.run('UPDATE payments SET user_id=? WHERE booking_id=?', [user.id, row.id]);
      await t.run('UPDATE manual_payments SET user_id=? WHERE booking_id=?', [user.id, row.id]);
    });
    return send(res, 200, { ok: true, booking: bookingOut(await db.one(BOOKING_SQL + ' WHERE b.id=?', [row.id])) });
  }
  if (m === 'POST' && (mm = p.match(/^\/api\/bookings\/(BK-[A-F0-9]+)\/cancel$/))) {
    needRole(user, 'user', 'owner', 'admin');
    const b = await db.one('SELECT * FROM bookings WHERE id=?', [mm[1]]);
    if (!b || (user.role !== 'admin' && b.user_id !== user.id)) throw new HttpError(404, 'الحجز غير موجود');
    if (b.status === 'pending_payment') {   // حجز غير مدفوع: يُلغى مباشرة ويُحرَّر الموعد
      await pay.cancelUnpaid(user, b.id); await manual.onCancelUnpaid(b.id);
      const st0 = await db.one('SELECT owner_id,name FROM stadiums WHERE id=?', [b.stadium_id]);
      if (st0 && st0.owner_id) await notify.add({ userId: st0.owner_id, type: 'booking_cancelled', title: 'العميل ألغى حجز', body: st0.name + ' — ' + b.date + ' الساعة ' + b.hour + ':00', link: '/owner-dashboard', ref: 'booking:' + b.id + ':cancelled-owner' });
      return send(res, 200, { ok: true });
    }
    if (b.status !== 'confirmed') throw bad('الحجز ملغي بالفعل');
    const n = cairoNow(), start = wall(b.date, b.hour);
    if (start <= n.wall) throw bad('انتهى موعد الحجز');
    if (user.role !== 'admin' && start - n.wall < CANCEL_HOURS * 3600000) throw bad('الإلغاء متاح قبل الموعد بـ ' + CANCEL_HOURS + ' ساعة على الأقل');
    await db.tx(async (t) => {
      await t.run("UPDATE bookings SET status='cancelled', cancelled_at=?, cancelled_by=? WHERE id=?", [now(), user.role === 'admin' && b.user_id !== user.id ? 'admin' : 'user', b.id]);
      await t.run('DELETE FROM booking_slots WHERE booking_id=?', [b.id]);
      await manual.recordRefund(b.id, t);
    });
    const st = await db.one('SELECT owner_id,name FROM stadiums WHERE id=?', [b.stadium_id]), when = b.date + ' الساعة ' + b.hour + ':00';
    if (st && st.owner_id) await notify.add({ userId: st.owner_id, type: 'booking_cancelled', title: 'العميل ألغى حجز', body: st.name + ' — ' + when, link: '/owner-dashboard', ref: 'booking:' + b.id + ':cancelled-owner' });
    if (b.user_id !== user.id) {   // المسؤول ألغى: اللاعب لازم يعرف (وبريده كمان)
      await notify.add({ userId: b.user_id, type: 'booking_cancelled', title: 'تم إلغاء حجزك', body: (st ? st.name : '') + ' — ' + when, link: '/my-booking', ref: 'booking:' + b.id + ':cancelled-player' });
      await notify.emailTo(b.user_id, { title: 'تم إلغاء حجزك', lines: [(st ? 'ملعب ' + st.name + ' — ' : '') + when + '.', 'رقم الحجز: ' + b.id], cta: 'افتح حجوزاتي', link: appBase() + '/my-booking' });
    }
    return send(res, 200, { ok: true });
  }
  /* ---------- الإشعارات ---------- */
  if (p.startsWith('/api/notifications')) {
    needRole(user, 'user', 'owner', 'admin');
    if (m === 'GET' && p === '/api/notifications') return send(res, 200, await notify.list(user.id, { limit: +url.searchParams.get('limit') || 50, offset: +url.searchParams.get('offset') || 0 }));
    if (m === 'POST' && p === '/api/notifications/read') {
      const b = await readBody(req, 5000);
      const n = await notify.markRead(user.id, Array.isArray(b.ids) ? b.ids : null);   // بدون ids: الكل
      return send(res, 200, { ok: true, changed: n, unread: await notify.unread(user.id) });
    }
  }
  /* ---------- المحادثات (لاعب ↔ صاحب ملعب) ---------- */
  if (p.startsWith('/api/chat/')) {
    needRole(user, 'user', 'owner', 'admin');
    if (m === 'GET' && p === '/api/chat/threads') return send(res, 200, { threads: await chat.threads(user), unread: await chat.totalUnread(user) });
    if (m === 'POST' && p === '/api/chat/threads') { const b = await readBody(req, 3000); return send(res, 201, { thread: await chat.openThread(user, b) }); }
    if ((mm = p.match(/^\/api\/chat\/threads\/(\d+)\/messages$/))) {
      if (m === 'GET') return send(res, 200, await chat.messages(user, mm[1], url.searchParams.get('after')));
      if (m === 'POST') { const b = await readBody(req, 4000); return send(res, 201, { message: await chat.post(user, mm[1], b.body), unread: await chat.totalUnread(user) }); }
    }
    if (m === 'POST' && (mm = p.match(/^\/api\/chat\/threads\/(\d+)\/read$/))) { await readBody(req, 1000); return send(res, 200, await chat.read(user, mm[1])); }
  }
  /* ---------- مقترحات الملاعب (توصية بسيطة من سجل اللاعب، بدون أي خدمة خارجية) ---------- */
  if (m === 'GET' && p === '/api/suggestions') {
    needRole(user, 'user', 'owner');   // المسؤول لا تصله توصيات
    return send(res, 200, { suggestions: await suggestFor(user) });
  }
  /* لوحة صاحب الملعب — كل استعلام مقيّد بـ owner_id = المستخدم الحالي */
  if (p.startsWith('/api/owner/') && p !== '/api/owner/register') {
    needRole(user, 'owner');
    if (await manual.roleRoute(req, res, url, user)) return;
    if (m === 'GET' && p === '/api/owner/stadiums') return send(res, 200, { stadiums: (await db.q('SELECT * FROM stadiums WHERE owner_id=? ORDER BY created_at', [user.id])).map(r => Object.assign(stadiumOut(r), manual.cfgOut(r))) });
    if (m === 'GET' && p === '/api/owner/bookings') {
      const rows = await db.q(BOOKING_SQL + ' WHERE s.owner_id=? ORDER BY b.date DESC, b.hour DESC', [user.id]);
      const tm = await trustScores(rows.map(r => r.user_id));   // نقاط ثقة العميل تظهر لصاحب الملعب بجانب اسمه
      return send(res, 200, { bookings: rows.map(r => Object.assign(bookingOut(r), { userTrust: tm[r.user_id] || null })) });
    }
    if (m === 'POST' && p === '/api/owner/stadiums') {
      if ((await db.one('SELECT COUNT(*) c FROM stadiums WHERE owner_id=?', [user.id])).c >= 10) throw bad('وصلت للحد الأقصى من الملاعب');
      const b = await readBody(req, 20000), st = cleanStadium(Object.assign({ type: '11' }, b)), id = newStadiumId();
      await db.run('INSERT INTO stadiums(id,owner_id,name,location,location_ar,type,type_label,players,price,rating,features,images,bookable,published,open_hour,close_hour,surface,size,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?,0,0,?,?,?,?,?,?,?)',
        [id, user.id, st.name, st.location, st.location_ar, st.type, st.type_label, st.players, st.price || 100, st.features || '[]', '[]', st.open_hour || 8, st.close_hour || 24, st.surface || '', st.size || '', st.description || '', now(), now()]);
      return send(res, 201, { stadium: ownerOut(await db.one('SELECT * FROM stadiums WHERE id=?', [id])) });
    }
    if ((mm = p.match(/^\/api\/owner\/stadiums\/(s[a-f0-9]+)$/)) && m === 'PUT') {
      const b = await readBody(req, 20000), o = cleanStadium(b, true);
      if (o.published === 1) { const cur = await db.one('SELECT price FROM stadiums WHERE id=? AND owner_id=?', [mm[1], user.id]); if (cur && (o.price || cur.price) < 1) throw bad('حدّد السعر قبل النشر'); }
      if (!(await updateStadium(mm[1], o, user.id))) throw new HttpError(404, 'الملعب غير موجود');
      return send(res, 200, { stadium: ownerOut(await db.one('SELECT * FROM stadiums WHERE id=?', [mm[1]])) });
    }
    if ((mm = p.match(/^\/api\/owner\/stadiums\/(s[a-f0-9]+)\/images$/))) {
      const s = await db.one('SELECT * FROM stadiums WHERE id=? AND owner_id=?', [mm[1], user.id]); if (!s) throw new HttpError(404, 'الملعب غير موجود');
      const imgs = JSON.parse(s.images);
      if (m === 'POST') {
        if (imgs.length >= MAX_IMAGES) throw bad('الحد الأقصى ' + MAX_IMAGES + ' صور');
        const b = await readBody(req, 2600000), mt = typeof b.dataUrl === 'string' && b.dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!mt) throw bad('الصورة يجب أن تكون JPG أو PNG أو WEBP');
        const buf = Buffer.from(mt[2], 'base64'); if (buf.length > 1800000) throw bad('حجم الصورة كبير (الحد 1.8 ميجابايت)');
        const magic = buf.subarray(0, 4).toString('hex'), ext = magic.startsWith('ffd8ff') ? 'jpg' : magic === '89504e47' ? 'png' : (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') ? 'webp' : null;
        if (!ext) throw bad('ملف الصورة غير صالح');
        const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
        await storage.put('uploads/' + name, buf, MIME_BY_EXT[ext], { filename: typeof b.filename === 'string' ? b.filename.slice(0, 200) : null });   // BLOB في MySQL افتراضيًا، أو قرص محلي
        imgs.push('uploads/' + name); await db.run('UPDATE stadiums SET images=?, updated_at=? WHERE id=?', [JSON.stringify(imgs), now(), s.id]);
        return send(res, 201, { stadium: ownerOut(await db.one('SELECT * FROM stadiums WHERE id=?', [s.id])) });
      }
      if (m === 'DELETE') { const b = await readBody(req, 2000); return send(res, 200, { stadium: await dropImage(s.id, b.path, user.id) }); }
    }
    /* إغلاق فترات معيّنة (صيانة / حجز خاص / إجازة) */
    if ((mm = p.match(/^\/api\/owner\/stadiums\/(s[a-f0-9]+)\/blocks(?:\/(\d+))?$/))) {
      const s = await db.one('SELECT * FROM stadiums WHERE id=? AND owner_id=?', [mm[1], user.id]); if (!s) throw new HttpError(404, 'الملعب غير موجود');
      if (m === 'GET' && !mm[2]) return send(res, 200, { blocks: await blocksOf(s.id) });
      if (m === 'POST' && !mm[2]) {
        const b = await readBody(req, 3000), n = cairoNow();
        if (!validDate(b.date) || b.date < n.date || Date.parse(b.date + 'T00:00:00Z') - Date.parse(n.date + 'T00:00:00Z') > 365 * 86400000) throw bad('اختر تاريخًا صحيحًا لا يسبق اليوم', 'date');
        if (!Number.isInteger(b.from) || !Number.isInteger(b.to) || b.from < 0 || b.to > 24 || b.from >= b.to) throw bad('حدّد فترة صحيحة (من/إلى)', 'from');
        if (b.reason != null && (typeof b.reason !== 'string' || b.reason.length > 100)) throw bad('السبب طويل جدًا', 'reason');
        if ((await db.one('SELECT COUNT(*) c FROM stadium_blocks WHERE stadium_id=?', [s.id])).c >= 300) throw bad('وصلت للحد الأقصى من الفترات المغلقة');
        await db.tx(async (t) => {
          if (await t.one("SELECT 1 x FROM bookings WHERE stadium_id=? AND date=? AND status IN('confirmed','pending_payment') AND hour<? AND hour+duration>?", [s.id, b.date, b.to, b.from])) throw new HttpError(409, 'يوجد حجز مؤكد في هذه الفترة؛ ألغِ الحجز أولًا ثم أغلق الفترة');
          await t.run('INSERT INTO stadium_blocks(stadium_id,date,hour_from,hour_to,reason,created_at) VALUES(?,?,?,?,?,?)', [s.id, b.date, b.from, b.to, (b.reason || '').trim(), now()]);
        });
        return send(res, 201, { blocks: await blocksOf(s.id) });
      }
      if (m === 'DELETE' && mm[2]) { if (!(await db.run('DELETE FROM stadium_blocks WHERE id=? AND stadium_id=?', [+mm[2], s.id])).changes) throw new HttpError(404, 'الفترة غير موجودة'); return send(res, 200, { blocks: await blocksOf(s.id) }); }
    }
    /* المالك يلغي حجزًا على ملعبه (يُسجَّل السبب ويظهر للعميل في «حجوزاتي») */
    if (m === 'POST' && (mm = p.match(/^\/api\/owner\/bookings\/(BK-[A-F0-9]+)\/cancel$/))) {
      const b = await db.one('SELECT b.* FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE b.id=? AND s.owner_id=?', [mm[1], user.id]);
      if (!b) throw new HttpError(404, 'الحجز غير موجود');
      const body = await readBody(req, 2000);
      if (body.reason != null && (typeof body.reason !== 'string' || body.reason.length > 200)) throw bad('السبب طويل جدًا');
      if (b.status !== 'confirmed') throw bad('الحجز ملغي بالفعل');
      if (wall(b.date, b.hour) <= cairoNow().wall) throw bad('انتهى موعد الحجز');
      await db.tx(async (t) => {
        await t.run("UPDATE bookings SET status='cancelled', cancelled_at=?, cancelled_by='owner', cancel_reason=? WHERE id=?", [now(), (body.reason || '').trim(), b.id]);
        await t.run('DELETE FROM booking_slots WHERE booking_id=?', [b.id]);
        await manual.recordRefund(b.id, t);
      });
      { const st = await db.one('SELECT name FROM stadiums WHERE id=?', [b.stadium_id]), when = b.date + ' الساعة ' + b.hour + ':00';
        await notify.add({ userId: b.user_id, type: 'booking_cancelled', title: 'صاحب الملعب ألغى حجزك', body: (st ? st.name : '') + ' — ' + when + (body.reason ? ' — السبب: ' + String(body.reason).trim() : ''), link: '/my-booking', ref: 'booking:' + b.id + ':cancelled-player' });
        await notify.emailTo(b.user_id, { title: 'صاحب الملعب ألغى حجزك', lines: [(st ? 'ملعب ' + st.name + ' — ' : '') + when + '.', 'رقم الحجز: ' + b.id + (body.reason ? ' — السبب: ' + String(body.reason).trim() : '')], cta: 'افتح حجوزاتي', link: appBase() + '/my-booking' }); }
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'غير موجود');
  }
  /* لوحة المسؤول */
  if (p.startsWith('/api/admin/')) {
    needRole(user, 'admin');
    if (await manual.roleRoute(req, res, url, user)) return;
    if (m === 'GET' && p === '/api/admin/overview') {
      const codes = (await db.q('SELECT c.*, u.name used_name, u.email used_email FROM owner_codes c LEFT JOIN users u ON u.id=c.used_by ORDER BY c.created_at DESC'))
        .map(c => ({ id: c.id, hint: c.hint, label: c.label, state: codeState(c), expiresAt: c.expires_at, createdAt: c.created_at, usedAt: c.used_at, usedBy: c.used_by ? { name: c.used_name, email: c.used_email } : null, replacedBy: c.replaced_by }));
      /* أكواد التفعيل تظهر في ثلاث جداول (غير مستخدمة / مستخدمة / ملغاة أو منتهية)، لكل واحد صفحته */
      const codeGroups = { active: codes.filter(c => c.state === 'active'), used: codes.filter(c => c.state === 'used'), dead: codes.filter(c => c.state === 'revoked' || c.state === 'expired') };
      const groupPage = k => {
        const pg = pageOf(url, 'codes_' + k), list = codeGroups[k];
        return { rows: pg ? list.slice(pg.offset, pg.offset + pg.size) : list, meta: pageMeta(list.length, pg) };
      };
      const gA = groupPage('active'), gU = groupPage('used'), gD = groupPage('dead');
      const gid = await guestUserId();   // حجوزات بدون حساب تظهر في لوحة التحكم باسم «زائر»
      const bk = await sqlPage(url, 'bookings', 'SELECT COUNT(*) n FROM bookings', BOOKING_SQL + ' ORDER BY b.created_at DESC',
        async r => Object.assign(bookingOut(r), { userEmail: r.user_id === gid ? 'زائر (بدون حساب)' : ((await db.one('SELECT email FROM users WHERE id=?', [r.user_id])) || {}).email }));
      const us = await sqlPage(url, 'users', "SELECT COUNT(*) n FROM users WHERE email<>'" + GUEST_EMAIL + "'", "SELECT id,name,email,phone,role,status,created_at createdAt, (SELECT COUNT(*) FROM bookings b WHERE b.user_id=users.id) bookings, (SELECT COUNT(*) FROM stadiums s WHERE s.owner_id=users.id) stadiums FROM users WHERE email<>'" + GUEST_EMAIL + "' ORDER BY id");
      const ow = await sqlPage(url, 'owners', "SELECT COUNT(*) n FROM users WHERE role='owner'", "SELECT u.id,u.name,u.email,u.phone,u.status,u.created_at createdAt,(SELECT group_concat(name, ' | ') FROM stadiums WHERE owner_id=u.id) stadiums,(SELECT hint FROM owner_codes WHERE used_by=u.id) codeHint FROM users u WHERE u.role='owner' ORDER BY u.id");
      const st = await sqlPage(url, 'stadiums', 'SELECT COUNT(*) n FROM stadiums', "SELECT s.*, u.name owner_name, (SELECT COUNT(*) FROM bookings b WHERE b.stadium_id=s.id) bookings, (SELECT COUNT(*) FROM bookings b WHERE b.stadium_id=s.id AND b.status='confirmed') confirmed FROM stadiums s LEFT JOIN users u ON u.id=s.owner_id ORDER BY s.created_at",
        r => Object.assign(stadiumOut(r), manual.cfgOut(r), { ownerName: r.owner_name || null, bookings: r.bookings, confirmed: r.confirmed }));
      const ms = await sqlPage(url, 'messages', 'SELECT COUNT(*) n FROM messages', 'SELECT * FROM messages ORDER BY created_at DESC',
        x => ({ id: x.id, name: x.name, email: x.email, subject: x.subject, message: x.message, createdAt: x.created_at }));
      const pgPay = pageOf(url, 'payments');
      const payRows = await pay.adminList(pgPay ? { limit: pgPay.size, offset: pgPay.offset } : {});
      /* أرقام النظرة العامة تُحسب على كل البيانات في قاعدة البيانات، لا على الصفحة الحالية */
      const stats = {
        bookings: (await db.one('SELECT COUNT(*) n FROM bookings')).n,
        confirmed: (await db.one("SELECT COUNT(*) n FROM bookings WHERE status='confirmed'")).n,
        value: Number((await db.one("SELECT COALESCE(SUM(price),0) v FROM bookings WHERE status='confirmed'")).v) || 0,
        players: (await db.one("SELECT COUNT(*) n FROM users WHERE role='user' AND email<>?", [GUEST_EMAIL])).n,
        owners: (await db.one("SELECT COUNT(*) n FROM users WHERE role='owner'")).n,
        suspended: (await db.one("SELECT COUNT(*) n FROM users WHERE status='suspended'")).n,
        messages: (await db.one('SELECT COUNT(*) n FROM messages')).n,
        activeCodes: codeGroups.active.length
      };
      return send(res, 200, {
        bookings: bk.rows, users: us.rows, owners: ow.rows, stadiums: st.rows, messages: ms.rows, payments: payRows,
        codes, codesActive: gA.rows, codesUsed: gU.rows, codesDead: gD.rows,
        pages: { bookings: bk.meta, users: us.meta, owners: ow.meta, stadiums: st.meta, messages: ms.meta, payments: pageMeta(await pay.adminCount(), pgPay), codesActive: gA.meta, codesUsed: gU.meta, codesDead: gD.meta },
        stats
      });
    }
    if (m === 'POST' && p === '/api/admin/codes') {
      const b = await readBody(req, 2000);
      if (!text(b.label, 3, 80)) throw bad('اكتب اسم صاحب الملعب أو ملاحظة التحقق (3 أحرف على الأقل)', 'label');
      const days = Number.isInteger(b.days) ? b.days : 7; if (days < 1 || days > 90) throw bad('مدة الصلاحية من 1 إلى 90 يومًا', 'days');
      return send(res, 201, await createCode(user.id, b.label.trim(), days));
    }
    if ((mm = p.match(/^\/api\/admin\/codes\/(\d+)\/(revoke|replace)$/)) && m === 'POST') {
      const c = await db.one('SELECT * FROM owner_codes WHERE id=?', [+mm[1]]); if (!c) throw new HttpError(404, 'الكود غير موجود');
      if (c.status === 'used') throw new HttpError(409, 'لا يمكن تعديل كود مستخدم بالفعل');
      if (mm[2] === 'revoke') { await db.run("UPDATE owner_codes SET status='revoked' WHERE id=? AND status='active'", [c.id]); return send(res, 200, { ok: true }); }
      const b = await readBody(req, 2000), days = Number.isInteger(b.days) ? b.days : 7; if (days < 1 || days > 90) throw bad('مدة الصلاحية من 1 إلى 90 يومًا', 'days');
      const r = await db.tx(async (t) => {
        await t.run("UPDATE owner_codes SET status='revoked' WHERE id=? AND status='active'", [c.id]);
        return await createCode(user.id, c.label, days, c.id, t);
      });
      return send(res, 201, r);
    }
    if ((mm = p.match(/^\/api\/admin\/stadiums\/([a-z0-9]+)$/)) && m === 'PATCH') {
      const b = await readBody(req, 2000), o = {};
      if (b.price !== undefined) { if (!Number.isInteger(b.price) || b.price < 1 || b.price > 100000) throw bad('أدخل سعرًا صحيحًا'); o.price = b.price; }
      if (b.bookable !== undefined) o.bookable = b.bookable ? 1 : 0;
      if (b.published !== undefined) o.published = b.published ? 1 : 0;
      if (!(await updateStadium(mm[1], o))) throw new HttpError(404, 'الملعب غير موجود');
      return send(res, 200, { ok: true });
    }
    if ((mm = p.match(/^\/api\/admin\/stadiums\/(s?[a-z0-9]+)$/)) && m === 'PUT') {
      const o = cleanStadium(await readBody(req, 20000), true); if (!Object.keys(o).length) throw bad('لا توجد بيانات للتحديث');
      if (!(await updateStadium(mm[1], o))) throw new HttpError(404, 'الملعب غير موجود');
      return send(res, 200, { stadium: ownerOut(await db.one('SELECT * FROM stadiums WHERE id=?', [mm[1]])) });
    }
    if ((mm = p.match(/^\/api\/admin\/stadiums\/(s?[a-z0-9]+)\/images$/)) && m === 'DELETE') { const b = await readBody(req, 2000); return send(res, 200, { stadium: await dropImage(mm[1], b.path) }); }
    if ((mm = p.match(/^\/api\/admin\/users\/(\d+)\/(suspend|unsuspend)$/)) && m === 'POST') {
      const t = await db.one('SELECT id, role FROM users WHERE id=?', [+mm[1]]);
      if (!t) throw new HttpError(404, 'هذا الحساب غير موجود');
      if (t.role === 'admin' || t.id === user.id) throw bad('لا يمكن إيقاف حساب المسؤول');
      if (mm[2] === 'suspend') { await db.run("UPDATE users SET status='suspended' WHERE id=?", [t.id]); await db.run('DELETE FROM sessions WHERE user_id=?', [t.id]); }
      else await db.run("UPDATE users SET status='active' WHERE id=?", [t.id]);
      return send(res, 200, { ok: true });
    }

    /* حذف حساب (لاعب أو صاحب ملعب) نهائيًا، وحذف ملعب نهائيًا. كلاهما يمرّ على purgeData (معاملة واحدة، حذف ديناميكي بحسب المفاتيح الأجنبية).
       - المسؤول لا يُحذف أبدًا (لا هو نفسه ولا آخر مسؤول).
       - صاحب الملعب الذي عنده ملاعب يُرفض حذفه إلا بخيار withStadiums الصريح. */
    if ((mm = p.match(/^\/api\/admin\/users\/(\d+)$/)) && m === 'DELETE') {
      const t = await db.one('SELECT id, role, email, name FROM users WHERE id=?', [+mm[1]]);
      if (!t) throw new HttpError(404, 'هذا الحساب غير موجود');
      if (t.id === user.id) throw bad('لا يمكنك حذف حسابك أنت');
      if (t.role === 'admin') throw bad('لا يمكن حذف حساب مسؤول');
      const b0 = await readBody(req, 2000), withStadiums = b0.withStadiums === true;
      const owned = (await db.q('SELECT id FROM stadiums WHERE owner_id=?', [t.id])).map(x => x.id);
      if (owned.length && !withStadiums) throw new HttpError(409, 'صاحب الملعب عنده ' + owned.length + ' ملعب. احذف الملاعب الأول أو انقلها، وبعدها احذفه.', undefined, { ownsStadiums: owned.length });
      const r = await purgeData({ stadiumIds: owned, userId: t.id }, '[حذف حساب] ' + t.id + ' (' + t.email + ')');
      console.log('[حذف حساب] تم حذف ' + (t.role === 'owner' ? 'صاحب الملعب ' : 'اللاعب ') + t.email + ' مع ' + r.bookings + ' حجز و' + owned.length + ' ملعب');
      return send(res, 200, { ok: true, email: t.email, bookings: r.bookings, stadiums: owned.length, removed: r.removed });
    }
    if ((mm = p.match(/^\/api\/admin\/stadiums\/(s?[a-z0-9]+)$/)) && m === 'DELETE') {
      const st = await db.one('SELECT id, name FROM stadiums WHERE id=?', [mm[1]]);
      if (!st) throw new HttpError(404, 'الملعب غير موجود');
      const r = await purgeData({ stadiumIds: [st.id], userId: null }, '[حذف ملعب] ' + st.id);
      console.log('[حذف ملعب] تم حذف الملعب ' + st.name + ' (' + st.id + ') مع ' + r.bookings + ' حجز');
      return send(res, 200, { ok: true, bookings: r.bookings, removed: r.removed });
    }
    if ((mm = p.match(/^\/api\/admin\/messages\/(\d+)$/)) && m === 'DELETE') { await db.run('DELETE FROM messages WHERE id=?', [+mm[1]]); return send(res, 200, { ok: true }); }
    throw new HttpError(404, 'غير موجود');
  }
  throw new HttpError(404, 'غير موجود');
}

/* ---------- الملفات الثابتة ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.json': 'application/json; charset=utf-8' };
/* سياسة الأمان: كل شيء من نفس الموقع، مع استثناءات ضيقة لخدمات نحتاجها فعليًا.
   Google Identity Services (زر «المتابعة بحساب جوجل») يحتاج: السكربت، إطار الحساب، الاتصال، والأنماط. */
const GSI = 'https://accounts.google.com/gsi/';
const CSP = "default-src 'self'; "
  + "script-src 'self' https://accounts.google.com/gsi/client; "
  + "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com https://accounts.google.com/gsi/style; "
  + "font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com; "
  + "img-src 'self' data: https://*.googleusercontent.com; "
  + "connect-src 'self' " + GSI + "; "
  + "frame-src https://www.openstreetmap.org " + GSI + "; "
  + "frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/* ---------- SEO: وسوم عربية لكل صفحة، robots.txt، sitemap.xml ---------- */
const SITE_AR = 'عالم الشباب', SITE_FULL = 'عالم الشباب 3ALM ELSHABAB';
const escHtml = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function siteBase(req) {
  const env = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;
  const dom = (process.env.RAILWAY_PUBLIC_DOMAIN || '').trim();
  if (dom) return 'https://' + dom.replace(/\/+$/, '');
  const host = (req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
  return host ? 'https://' + host : '';
}

const SEO_STATIC = {
  '/': ['عالم الشباب — حجز ملاعب كرة القدم في سوهاج', 'احجز ملعب كرة القدم في سوهاج أونلاين في دقيقة: مواعيد متاحة، أسعار واضحة، وتأكيد فوري. عالم الشباب 3ALM ELSHABAB.', 'index,follow'],
  '/stadiums': ['الملاعب المتاحة للحجز — عالم الشباب سوهاج', 'كل ملاعب كرة القدم المتاحة للحجز في سوهاج: سعر الساعة، نوع الملعب، والمواعيد المتاحة.', 'index,follow'],
  '/about': ['عن عالم الشباب — منصة حجز ملاعب سوهاج', 'منصة عالم الشباب لحجز ملاعب كرة القدم في سوهاج: حجز أونلاين سهل لِلّاعبين وأصحاب الملاعب.', 'index,follow'],
  '/contact': ['تواصل معنا — عالم الشباب', 'راسل فريق عالم الشباب لأي استفسار عن حجز ملاعب كرة القدم في سوهاج.', 'index,follow'],
  '/privacy': ['سياسة الخصوصية — عالم الشباب', 'ما البيانات التي نجمعها في منصة عالم الشباب، وكيف نحافظ عليها، وكيف تطلب حذفها.', 'index,follow'],
  '/terms': ['الشروط والأحكام — عالم الشباب', 'شروط استخدام منصة عالم الشباب لحجز ملاعب كرة القدم في سوهاج.', 'index,follow']
};
const SEO_NOINDEX = ['/login', '/register', '/forgot', '/profile', '/my-booking', '/admin', '/owner-login', '/owner-register', '/owner-dashboard', '/checkout', '/payment', '/v'];

async function pageSeo(pathname, req) {
  const base = siteBase(req);
  const image = base + '/images/stadium-a.jpg';
  const p = pathname.replace(/\/+$/, '') || '/';
  let title, desc, robots = 'index,follow', canonical = base + p, jsonld = null;
  const st = p.startsWith('/stadium/') ? await db.one('SELECT id,name,location_ar,location,price,type,type_label,players,open_hour open,close_hour close,features,images,published FROM stadiums WHERE id=?', [decodeURIComponent(p.slice(9))]) : null;
  if (st && st.published) {
    title = st.name + ' — حجز ملعب في سوهاج | ' + SITE_AR;
    desc = 'احجز ' + st.name + ' في ' + (st.location_ar || st.location) + ' — ' + st.price + ' جنيه للساعة، ' + (st.type_label || st.type) + '. مواعيد متاحة وحجز أونلاين فوري.';
    let feats = []; try { feats = JSON.parse(st.features || '[]'); } catch (e) {}
    jsonld = {
      '@context': 'https://schema.org', '@type': 'SportsActivityLocation',
      name: st.name, url: canonical, image, priceRange: st.price + ' EGP/hour',
      address: { '@type': 'PostalAddress', addressLocality: st.location_ar || st.location, addressRegion: 'Sohag', addressCountry: 'EG' },
      openingHours: 'Mo-Su ' + String(st.open).padStart(2, '0') + ':00-' + String(st.close).padStart(2, '0') + ':00',
      amenityFeature: feats.slice(0, 6).map(f => ({ '@type': 'LocationFeatureSpecification', name: String(f), value: true }))
    };
  } else if (p.startsWith('/stadium/')) {
    title = 'الملعب غير موجود — ' + SITE_AR; desc = 'الملعب غير متاح.'; robots = 'noindex,follow';
  } else if (SEO_STATIC[p]) {
    title = SEO_STATIC[p][0]; desc = SEO_STATIC[p][1]; robots = SEO_STATIC[p][2];
  } else if (SEO_NOINDEX.some(x => p === x || p.startsWith(x + '/'))) {
    title = SITE_AR + ' — حجز ملاعب كرة القدم في سوهاج'; desc = SEO_STATIC['/'][1]; robots = 'noindex,follow';
  } else {
    title = SITE_AR + ' — حجز ملاعب كرة القدم في سوهاج'; desc = SEO_STATIC['/'][1]; robots = 'noindex,follow';
  }
  if (!jsonld) jsonld = {
    '@context': 'https://schema.org', '@type': 'WebSite', name: SITE_FULL, alternateName: ['عالم الشباب', '3ALM ELSHABAB'], url: base + '/', inLanguage: 'ar',
    potentialAction: { '@type': 'SearchAction', target: base + '/stadiums?q={search_term_string}', 'query-input': 'required name=search_term_string' }
  };
  return { title, desc, robots, canonical, image, jsonld };
}

function injectSeo(html, m) {
  const v = (process.env.SITE_VERIFICATION || '').trim();
  const tags = [
    '<title>' + escHtml(m.title) + '</title>',
    '<meta name="description" content="' + escHtml(m.desc) + '">',
    '<link rel="canonical" href="' + escHtml(m.canonical) + '">',
    '<meta name="robots" content="' + escHtml(m.robots) + '">',
    v ? '<meta name="google-site-verification" content="' + escHtml(v) + '">' : '',
    '<meta property="og:site_name" content="' + SITE_FULL + '">',
    '<meta property="og:locale" content="ar_EG">',
    '<meta property="og:type" content="website">',
    '<meta property="og:title" content="' + escHtml(m.title) + '">',
    '<meta property="og:description" content="' + escHtml(m.desc) + '">',
    '<meta property="og:url" content="' + escHtml(m.canonical) + '">',
    '<meta property="og:image" content="' + escHtml(m.image) + '">',
    '<meta property="og:image:alt" content="' + SITE_FULL + '">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + escHtml(m.title) + '">',
    '<meta name="twitter:description" content="' + escHtml(m.desc) + '">',
    '<meta name="twitter:image" content="' + escHtml(m.image) + '">',
    '<script type="application/ld+json">' + JSON.stringify(m.jsonld).replace(/<\//g, '<\\/') + '</script>'
  ].filter(Boolean).join('\n  ');
  return html.replace(/<title>[\s\S]*?<\/title>/, '').replace('</head>', '  ' + tags + '\n</head>');
}

function robotsTxt(req) {
  const base = siteBase(req);
  return ['User-agent: *', 'Allow: /',
    'Disallow: /admin', 'Disallow: /api/', 'Disallow: /owner-dashboard', 'Disallow: /my-booking', 'Disallow: /profile',
    'Disallow: /checkout/', 'Disallow: /payment/', 'Disallow: /v/', 'Disallow: /reset/', 'Disallow: /verify-email/', '',
    'Sitemap: ' + base + '/sitemap.xml', ''].join('\n');
}

async function sitemapXml(req) {
  const base = siteBase(req), today = new Date().toISOString().slice(0, 10);
  const rows = await db.q('SELECT id FROM stadiums WHERE published=1 ORDER BY id');
  const urls = ['/', '/stadiums', '/about', '/contact', '/privacy', '/terms'].map(p => ({ loc: base + p, pri: p === '/' ? '1.0' : '0.7' }))
    .concat(rows.map(r => ({ loc: base + '/stadium/' + encodeURIComponent(r.id), pri: '0.8' })));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.map(u => '  <url><loc>' + escHtml(u.loc) + '</loc><lastmod>' + today + '</lastmod><changefreq>weekly</changefreq><priority>' + u.pri + '</priority></url>').join('\n')
    + '\n</urlset>\n';
}

async function serveStatic(req, res, url) {
  let rel; try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  const spa = process.env.SERVE_LEGACY !== '1' && fs.existsSync(path.join(DIST, 'index.html')), ROOT = spa ? DIST : LEGACY_ROOT;
  if (rel === '/') rel = '/index.html';
  if (spa && !rel.startsWith('/uploads/') && !path.extname(rel)) rel = '/index.html';   // مسارات React (/checkout/BK-.. إلخ) تعود لـ index.html
  if (spa && rel === '/index.html') {                                                    // وسوم عربية لكل صفحة (تظهر للزوار ولجوجل)
    let html = '';
    try { html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8'); } catch (e) { html = ''; }
    if (html) {
      const out = injectSeo(html, await pageSeo(url.pathname, req));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : out);
    }
  }
  /* الصور المرفوعة: من وحدة التخزين (BLOB في MySQL افتراضيًا، أو قرص محلي) — بنفس المسار /uploads/<file> */
  if (rel.startsWith('/uploads/')) {
    const name = path.basename(rel.slice(9));
    if (!/^[a-f0-9]+\.(jpg|png|webp)$/.test(name)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    const lp = storage.localPath('uploads/' + name);
    if (lp && fs.existsSync(lp)) {
      res.writeHead(200, { 'Content-Type': MIME_BY_EXT[name.split('.').pop()], 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(lp).pipe(res);
    }
    const got = await storage.get('uploads/' + name);
    if (!got) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': got.contentType, 'Content-Length': got.body.length, 'Cache-Control': 'public, max-age=86400' });
    return res.end(got.body);
  }
  const base = ROOT, sub = rel.slice(1);
  const file = path.resolve(base, sub);
  if (!file.startsWith(base + path.sep) || sub.includes('\0')) { res.writeHead(403); return res.end('Forbidden'); }
  const ext = path.extname(file).toLowerCase();
  if (!MIME[ext] || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : ext === '.jpg' || ext === '.png' || ext === '.webp' ? 'public, max-age=86400' : 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

/* ---------- مقترحات الملاعب ----------
   توصية بسيطة وواضحة: نوع الملعب، المنطقة، السعر المعتاد، تكرار الحجز، والشعبية آخر 30 يومًا.
   كلها SQL/حساب عادي — بدون أي نموذج لغوي في مسار الطلب. */
const REASONS = {
  repeat: 'حجزت فيه قبل كده',
  type: 'نفس نوع الملعب اللي بتحجزه عادةً',
  area: 'في نفس المنطقة اللي بتحجز فيها',
  price: 'أرخص من اللي بتحجزه عادةً',
  popular: 'الأكثر حجزًا الفترة اللي فاتت',
  rated: 'الأعلى تقييمًا على المنصة'
};
async function suggestFor(user) {
  const since = now() - 30 * 86400000;
  const pop = new Map((await db.q("SELECT stadium_id, COUNT(*) c FROM bookings WHERE created_at>=? AND status IN('confirmed','pending_payment') GROUP BY stadium_id", [since])).map(r => [r.stadium_id, r.c]));
  const hist = await db.q("SELECT b.stadium_id, b.price, b.duration, s.type, s.location_ar FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE b.user_id=? AND b.status<>'cancelled' ORDER BY b.created_at DESC LIMIT 100", [user.id]);
  const top = key => { const m = new Map(); hist.forEach(h => m.set(h[key], (m.get(h[key]) || 0) + 1)); const e = [...m.entries()].sort((a, b) => b[1] - a[1])[0]; return e ? e[0] : null; };
  const topType = top('type'), topArea = top('location_ar');
  const avg = hist.length ? hist.reduce((n, h) => n + h.price / Math.max(1, h.duration), 0) / hist.length : 0;
  const before = new Set(hist.map(h => h.stadium_id));
  const rows = await db.q('SELECT * FROM stadiums WHERE ' + pub() + ' AND bookable=1');
  const scored = rows.map(s => {
    let score = s.rating * 0.5, reason = '';
    const p = pop.get(s.id) || 0;
    if (!hist.length) {                                    // لاعب جديد: الشعبية ثم التقييم
      score += p * 2;
      reason = p >= 1 ? 'popular' : 'rated';
    } else {
      if (before.has(s.id)) { score += 5; reason = reason || 'repeat'; }
      if (topType && s.type === topType) { score += 4; reason = reason || 'type'; }
      if (topArea && s.location_ar === topArea) { score += 4; reason = reason || 'area'; }
      if (avg && s.price <= avg + 1) { score += 3; reason = reason || 'price'; }
      if (p >= 2) { score += Math.min(4, p); reason = reason || 'popular'; }
      if (!reason) reason = 'rated';
    }
    return { s, score, reason };
  }).sort((a, b) => b.score - a.score || b.s.rating - a.s.rating).slice(0, 3);
  return scored.map(x => Object.assign(stadiumOut(x.s), { reason: REASONS[x.reason], reasonKey: x.reason }));
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin'); res.setHeader('Content-Security-Policy', CSP);
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET' && url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }); res.end(robotsTxt(req)); }
    else if (req.method === 'GET' && url.pathname === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }); res.end(await sitemapXml(req)); }
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
    else { res.writeHead(405); res.end(); }
  } catch (e) {
    if (e instanceof HttpError) { if (!res.headersSent) send(res, e.status, Object.assign({ error: e.message, field: e.field }, e.extra || {})); }
    else if (e && e.status >= 400 && e.status < 500 && e.message) { if (!res.headersSent) send(res, e.status, { error: e.message }); }   // أخطاء وحدة التخزين (مثل تجاوز حجم الملف) برسالة عربية واضحة
    else { console.error('[خطأ 500] ' + req.method + ' ' + url.pathname + ' —', e); if (!res.headersSent) send(res, 500, { error: 'حدث خطأ في الخادم', ref: 'E500' }); }
  }
});
bootstrap().then(() => server.listen(PORT, () => {
  notify.start();   // تذكير المباريات: يعمل مرة عند التشغيل ثم كل NOTIFY_REMINDER_MS (5 دقائق افتراضيًا)
  console.log('[الإشعارات] التذكير قبل المباراة كل ' + Math.round(notify.TICK_MS / 60000) + ' دقيقة');
  console.log('3ALM ELSHABAB يعمل على http://localhost:' + PORT);
  console.log('[البريد] ' + mail.status());
  console.log('[SMS] ' + sms.status());
})).catch(e => { console.error(e); process.exit(1); });
