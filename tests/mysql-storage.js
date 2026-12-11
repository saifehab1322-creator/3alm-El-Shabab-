/* فحص وحدة التخزين على MySQL (BLOB) من طرف لطرف:
   رفع صورة ملعب وقراءتها من /uploads، رفع إيصال دفع وقراءته من المسار المحمي فقط،
   مصفوفة الصلاحيات (اللاعب صاحب الحجز / صاحب الملعب / المسؤول / لاعب آخر / زائر)،
   حفظ النوع والاسم الأصلي والحجم، وحد الحجم برسالة عربية واضحة. */
const crypto = require('crypto');
const { execSync } = require('child_process');
const B = 'http://127.0.0.1:3115';
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 200) : '')); };
const sql = q => execSync(`mysql -h127.0.0.1 -P3307 -uroot alm_blob -N -B -e "${q}"`, { encoding: 'utf8' }).trim();
const future = d => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);

function client() {
  return {
    sid: '',
    async call(method, url, body, raw) {
      const h = { 'Content-Type': 'application/json' }; if (this.sid) h.Cookie = 'sid=' + this.sid;
      const r = await fetch(B + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = r.headers.get('set-cookie'); if (sc) { const m = sc.match(/sid=([a-f0-9]*)/); if (m) this.sid = m[1]; }
      if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') };
      let j = null; try { j = await r.json(); } catch (e) {}
      return { status: r.status, body: j };
    },
    get(u, raw) { return this.call('GET', u, undefined, raw); },
    post(u, b) { return this.call('POST', u, b === undefined ? {} : b); },
    put(u, b) { return this.call('PUT', u, b); }
  };
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');   // صورة PNG صالحة 1×1
const JPG = n => { const b = Buffer.alloc(n, 0x41); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
const verify = email => sql(`UPDATE users SET email_verified=1 WHERE email='${email}'`);

(async () => {
  const admin = client(), owner = client(), player = client(), other = client();
  ok('دخول المسؤول', (await admin.post('/api/login', { email: 'admin@3almelshabab.com', password: 'Adm1nTest99' })).status === 200);

  /* مالك + ملعب + تفعيل الدفع اليدوي (عشان الحجز يبقى بانتظار الدفع) */
  const code = (await admin.post('/api/admin/codes', { label: 'blob test', days: 7 })).body.code;
  const reg = await owner.post('/api/owner/register', { name: 'مالك', phone: '01098765432', email: 'own@b.com', password: 'Passw0rdX', code: code.body ? code.body.code : code, stadiumName: 'ملعب بلوب', address: 'سوهاج' });
  ok('تسجيل مالك', reg.status === 201, reg.status);
  const sid = (await owner.get('/api/owner/stadiums')).body.stadiums[0].id;
  await owner.put('/api/owner/stadiums/' + sid, { published: true, bookable: true });
  const setPay = await owner.put('/api/owner/stadiums/' + sid + '/payment', { instapay: { number: '01098765432', on: true }, vodafone: { number: '', on: false } });
  ok('تفعيل الدفع اليدوي للملعب', setPay.status === 200 && setPay.body.stadium.paySettings.instapay.on === true);

  /* 1) صورة الملعب: تُحفظ في القاعدة وتُقرأ من /uploads */
  const up = await owner.post('/api/owner/stadiums/' + sid + '/images', { dataUrl: 'data:image/png;base64,' + PNG.toString('base64'), filename: 'pitch-photo.png' });
  ok('رفع صورة الملعب', up.status === 201 && up.body.stadium.images.length === 1, up.status);
  const imgPath = up.body.stadium.images[0];
  const img = await client().get('/' + imgPath, true);
  ok('الصورة تُقرأ من /uploads بالنوع الصح', img.status === 200 && img.type === 'image/png' && img.buf.equals(PNG), { status: img.status, type: img.type, bytes: img.buf.length });
  const imgMeta = sql(`SELECT CONCAT(content_type,'|',byte_size,'|',filename) FROM file_blobs WHERE k='${imgPath}'`);
  ok('النوع والحجم والاسم الأصلي محفوظين للصورة', imgMeta === 'image/png|' + PNG.length + '|pitch-photo.png', imgMeta);
  ok('الصور نفسها مش مكررة في ملفات على القرص', execSync('find /tmp/dblob -type f | wc -l', { encoding: 'utf8' }).trim() === '0');

  /* 2) إيصال دفع: يُحفظ في القاعدة ويُقرأ بالصلاحيات فقط */
  const pr = await player.post('/api/register', { name: 'لاعب', email: 'p@b.com', phone: '01011112222', password: 'Passw0rdX' });
  const uid = pr.body.user.id;
  const token = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  sql(`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('${hash}',${uid},${Date.now() + 3600000})`);
  verify('p@b.com'); player.sid = token;
  const bk = await player.post('/api/bookings', { stadiumId: sid, date: future(2), hour: 19, duration: 1, name: 'لاعب', phone: '01011112222' });
  ok('حجز بانتظار الدفع', bk.status === 201 && bk.body.booking.status === 'pending_payment', bk.body && bk.body.booking && bk.body.booking.status);
  const bid = bk.body.booking.id;
  const mth = await player.post('/api/payments/booking/' + bid + '/method', { method: 'instapay' });
  ok('اختيار InstaPay', mth.status === 200 && !!mth.body.methods.instapay);
  const sub = await player.post('/api/payments/booking/' + bid + '/submit', { reference: 'TRX-1', receipt: 'data:image/png;base64,' + PNG.toString('base64'), receiptName: 'transfer.png' });
  ok('إرسال الإيصال', sub.status === 200 && sub.body.manual.hasReceipt === true, sub.body && sub.body.manual);
  const rcpMeta = sql("SELECT CONCAT(content_type,'|',byte_size,'|',filename) FROM file_blobs WHERE k LIKE 'receipts/%'");
  ok('نوع الإيصال وحجمه واسمه محفوظين', rcpMeta === 'image/png|' + PNG.length + '|transfer.png', rcpMeta);

  const rcp = await player.get('/api/payments/booking/' + bid + '/receipt', true);
  ok('صاحب الحجز يقرأ إيصاله', rcp.status === 200 && rcp.buf.equals(PNG), { status: rcp.status, bytes: rcp.buf.length });
  const own = await owner.get('/api/payments/booking/' + bid + '/receipt', true);
  ok('صاحب الملعب يقرأ الإيصال', own.status === 200 && own.buf.equals(PNG), own.status);
  const adm = await admin.get('/api/payments/booking/' + bid + '/receipt', true);
  ok('المسؤول يقرأ الإيصال', adm.status === 200 && adm.buf.equals(PNG), adm.status);
  const anon = await client().get('/api/payments/booking/' + bid + '/receipt', true);
  ok('الزائر ممنوع (401)', anon.status === 401, anon.status);
  const or = await other.post('/api/register', { name: 'آخر', email: 'o@b.com', phone: '01011113333', password: 'Passw0rdX' });
  verify('o@b.com');
  const lg = await other.post('/api/login', { email: 'o@b.com', password: 'Passw0rdX' });
  ok('دخول لاعب آخر', lg.status === 200, lg.status);
  const deny = await other.get('/api/payments/booking/' + bid + '/receipt', true);
  ok('لاعب آخر ممنوع (404)', deny.status === 404, deny.status);
  const rname = sql("SELECT k FROM file_blobs WHERE k LIKE 'receipts/%'").split('/').pop();
  const pubTry = await client().get('/uploads/' + rname, true);
  ok('الإيصال مش متاح من مسار الصور العام', pubTry.status === 404, pubTry.status);

  /* 3) حد الحجم: رسالة عربية واضحة */
  const big = await owner.post('/api/owner/stadiums/' + sid + '/images', { dataUrl: 'data:image/jpeg;base64,' + JPG(2000000).toString('base64'), filename: 'huge.jpg' });
  ok('صورة أكبر من الحد مرفوضة برسالة عربية', big.status === 413 && /كبير/.test(big.body.error || ''), big.body);
  const bigRc = await player.post('/api/payments/booking/' + bid + '/submit', { reference: 'TRX-2', receipt: 'data:image/png;base64,' + Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024, 0x41)]).toString('base64') });
  ok('إيصال أكبر من الحد مرفوض', bigRc.status === 413, bigRc.status);

  console.log('\n== النتيجة: ' + pass + ' ناجح، ' + fail + ' فاشل');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); process.exit(2); });
