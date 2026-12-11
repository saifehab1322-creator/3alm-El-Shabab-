'use strict';
/* الدفع اليدوي: InstaPay وفودافون كاش على رقم صاحب الملعب، بجانب Paymob (server/payments.js) دون تعديل منطقه.
   - كل صاحب ملعب يحدد أرقامه ويشغّل/يوقف كل وسيلة لملعبه (وPaymob أيضًا لكل ملعب إن كان مفعّلًا على الخادم).
   - اللاعب يحوّل ويرسل رقم العملية (+ صورة إيصال اختيارية). لا شيء يُعتبر "مدفوع" إلا بتأكيد المالك أو المسؤول من الخادم.
   - الموعد يبقى محجوزًا (booking_slots) أثناء الانتظار فلا يُباع مرتين، ثم يُحرَّر تلقائيًا بعد المهلة.
   - الإيصال خاص: لا يُخدَّم من /uploads؛ يراه فقط اللاعب وصاحب الملعب والمسؤول. يُخزَّن عبر وحدة التخزين
     (BLOB داخل MySQL افتراضيًا، أو قرص محلي في التطوير) ويُقرأ من الخادم فقط.
   - الدفع المسترد: حجز مدفوع يُلغى يسجّل "مبلغ مستحق للعميل" ويعلّمه المالك "تم الاسترداد" بعد أن يحوّله يدويًا.
   كل الاستعلامات async (MySQL). */
const crypto = require('crypto');

const METHODS = { paymob: 'بطاقة / محفظة (Paymob)', instapay: 'InstaPay', vodafone: 'محفظة موبايل (فودافون / اتصالات / أورنج / WE كاش)', demo: 'دفع تجريبي (بدون خصم)' };
const MANUAL = ['instapay', 'vodafone'];

module.exports = function createManual(d) {
  const { db, now, HttpError, bad, send, readBody, needRole, limited, cairoNow, wall, BOOKING_SQL, bookingOut, stadiumOut, pay, storage } = d;
  const env = process.env;
  const HOLD_MIN = () => Math.max(1, +env.PAYMENT_HOLD_MINUTES || 30);                       // مهلة إرسال التحويل
  const REVIEW_MIN = () => Math.max(HOLD_MIN(), +env.REVIEW_HOLD_MINUTES || 180);            // مهلة مراجعة المالك بعد إرسال المرجع
  // أعمدة الدفع تُضاف في db.migrate().

  const newId = () => 'MP-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const mrow = bid => db.one('SELECT * FROM manual_payments WHERE booking_id=?', [bid]);
  const slotStart = (date, hour) => now() + (wall(date, hour) - cairoNow().wall);   // بداية الموعد بالمللي ثانية (توقيت القاهرة)

  /* وسائل الدفع المتاحة الآن للملعب */
  function methodsOf(s) {
    const o = {};
    if (pay.enabled && s.paymob_on !== 0) o.paymob = {};
    if (s.instapay_on && s.instapay_number) o.instapay = { number: s.instapay_number };
    if (s.vodafone_on && s.vodafone_number) o.vodafone = { number: s.vodafone_number };
    if (!Object.keys(o).length && pay.testMode && env.PAYMENT_DEMO !== '0') o.demo = {};   // الوضع التجريبي (PAYMENT_MODE=sandbox): لا توجد وسيلة دفع حقيقية، فتظهر وسيلة تجريبية تؤكد الحجز بدون خصم
    return o;
  }
  const payRequired = s => Object.keys(methodsOf(s)).length > 0;
  /* نهاية مهلة الحجز: لا تتجاوز بداية الموعد (مع حد أدنى دقيقة) */
  const holdUntil = (date, hour, minutes) => now() + Math.max(60000, Math.min(minutes * 60000, slotStart(date, hour) - now()));
  const initialHold = (date, hour) => holdUntil(date, hour, pay.enabled ? pay.holdMs / 60000 : HOLD_MIN());

  const cfgOut = s => ({ paySettings: {
    instapay: { number: s.instapay_number || '', on: !!s.instapay_on }, vodafone: { number: s.vodafone_number || '', on: !!s.vodafone_on },
    paymob: { on: s.paymob_on !== 0, available: !!pay.enabled } } });

  /* ---------- انتهاء المهل ---------- */
  async function expireHolds() {
    const rows = await db.q("SELECT b.id FROM bookings b JOIN manual_payments m ON m.booking_id=b.id WHERE b.status='pending_payment' AND m.status IN('awaiting','submitted') AND b.hold_expires_at IS NOT NULL AND b.hold_expires_at<=?", [now()]);
    for (const r of rows) {
      try {
        await db.tx(async (t) => {
          const up = await t.run("UPDATE bookings SET status='expired' WHERE id=? AND status='pending_payment'", [r.id]);
          if (up.changes) {
            await t.run('DELETE FROM booking_slots WHERE booking_id=?', [r.id]);
            await t.run("UPDATE manual_payments SET status='expired', updated_at=? WHERE booking_id=? AND status IN('awaiting','submitted')", [now(), r.id]);
          }
        });
      } catch (e) { console.error(e); }
    }
  }
  setInterval(() => { expireHolds().catch(e => console.error(e)); }, 30000).unref();

  /* ---------- الإلغاء والاسترداد ---------- */
  /* يُستدعى داخل معاملة الإلغاء بعد تحديث الحجز: يسجّل مبلغًا مستحقًا للعميل إن كان الحجز مدفوعًا (يدويًا أو Paymob).
     يقبل اتصال معاملة (t) عشان يبقى جزء من نفس المعاملة. */
  async function recordRefund(bid, t) {
    const x = t || db;
    const b = await x.one('SELECT * FROM bookings WHERE id=?', [bid]); if (!b || b.refund_status !== 'none') return;
    const paid = !!b.paid_at || !!(await x.one("SELECT 1 FROM payments WHERE booking_id=? AND status='paid'", [bid]));
    if (paid) await x.run("UPDATE bookings SET refund_amount=?, refund_status='owed' WHERE id=?", [b.price, bid]);
  }
  /* حجز غير مؤكد أُلغي (من اللاعب): نغلق صف الدفع اليدوي */
  const onCancelUnpaid = (bid, t) => (t || db).run("UPDATE manual_payments SET status='cancelled', updated_at=? WHERE booking_id=? AND status IN('awaiting','submitted')", [now(), bid]);

  /* ---------- مساعدات ---------- */
  const methodLabel = m => METHODS[m] || '';
  const manualOut = (p, includeRef) => p && ({ id: p.id, status: p.status, method: p.method, methodLabel: methodLabel(p.method), amount: p.amount, reference: includeRef === false ? undefined : p.sender_ref,
    hasReceipt: !!p.receipt_file, rejectReason: p.reject_reason, submittedAt: p.submitted_at || null });
  const stadiumRow = id => db.one('SELECT * FROM stadiums WHERE id=?', [id]);
  async function ownBooking(user, id) {
    const b = await db.one(BOOKING_SQL + ' WHERE b.id=?', [id]);
    if (!b || (b.user_id !== user.id && user.role !== 'admin')) throw new HttpError(404, 'الحجز غير موجود');
    return b;
  }
  async function detail(user, b) {
    const base = await pay.detail(user, b, await pay.latestPayment(b.id)), s = await stadiumRow(b.stadium_id), p = await mrow(b.id);
    const live = b.status === 'pending_payment' && b.hold_expires_at && b.hold_expires_at > now();
    const methods = {};
    if (live && s) for (const [k, v] of Object.entries(methodsOf(s))) methods[k] = Object.assign({ label: METHODS[k] }, v);
    return Object.assign(base, { methods, manual: manualOut(p), live: !!live, holdSecondsLeft: live ? Math.ceil((b.hold_expires_at - now()) / 1000) : 0,
      canPay: !!live && (!!base.canPay || Object.keys(methods).length > 0) && !(p && p.status === 'submitted') });
  }
  const bkRow = id => db.one(BOOKING_SQL + ' WHERE b.id=?', [id]);

  /* ---------- مسارات اللاعب ---------- */
  async function route(req, res, url, user) {
    const m = req.method, p = url.pathname; let mm;
    if (!(mm = p.match(/^\/api\/payments\/booking\/(BK-[A-F0-9]+)(?:\/(method|submit|receipt|demo-pay))?$/))) return false;
    needRole(user, 'user', 'owner', 'admin');
    await expireHolds();
    const sub = mm[2];
    if (m === 'GET' && !sub) return send(res, 200, await detail(user, await ownBooking(user, mm[1]))), true;
    if (m === 'GET' && sub === 'receipt') {   // الإيصال خاص: صاحب الحجز أو صاحب الملعب أو المسؤول فقط
      const b = await db.one('SELECT * FROM bookings WHERE id=?', [mm[1]]), mp = b && await mrow(b.id), s = b && await stadiumRow(b.stadium_id);
      if (!b || !mp || !mp.receipt_file || !(user.role === 'admin' || b.user_id === user.id || (s && s.owner_id === user.id))) throw new HttpError(404, 'غير موجود');
      const got = await storage.get('receipts/' + require('path').basename(mp.receipt_file));
      if (!got) throw new HttpError(404, 'غير موجود');
      res.writeHead(200, { 'Content-Type': got.contentType || 'image/jpeg', 'Content-Length': got.body.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.end(got.body); return true;
    }
    if (m === 'POST' && sub === 'method') {
      const b = await ownBooking(user, mm[1]); if (b.user_id !== user.id) throw new HttpError(403, 'غير مصرّح');
      const body = await readBody(req, 1000), k = String(body.method || '');
      if (b.status !== 'pending_payment' || !b.hold_expires_at || b.hold_expires_at <= now()) throw new HttpError(409, 'هذا الحجز لم يعد بانتظار الدفع');
      const s = await stadiumRow(b.stadium_id), avail = methodsOf(s), cur = await mrow(b.id);
      if (!avail[k]) throw bad('وسيلة الدفع غير متاحة لهذا الملعب', 'method');
      if (cur && cur.status === 'submitted' && k !== cur.method) throw new HttpError(409, 'أُرسل التحويل بالفعل. بانتظار تأكيد المالك');
      await db.tx(async (t) => {
        if (MANUAL.includes(k)) {
          if (cur) await t.run("UPDATE manual_payments SET method=?, status=CASE WHEN status='cancelled' THEN 'awaiting' ELSE status END, updated_at=? WHERE id=?", [k, now(), cur.id]);
          else await t.run('INSERT INTO manual_payments(id,booking_id,user_id,method,amount,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', [newId(), b.id, b.user_id, k, b.price, 'awaiting', now(), now()]);
          await t.run('UPDATE bookings SET pay_method=? WHERE id=?', [k, b.id]);
        } else if (k === 'demo') {
          if (cur && cur.status === 'awaiting') await t.run("UPDATE manual_payments SET status='cancelled', updated_at=? WHERE id=?", [now(), cur.id]);
          await t.run("UPDATE bookings SET pay_method='demo' WHERE id=?", [b.id]);
        } else {   // Paymob: نلغي أي دفع يدوي لم يُرسَل بعد
          if (cur && cur.status === 'awaiting') await t.run("UPDATE manual_payments SET status='cancelled', updated_at=? WHERE id=?", [now(), cur.id]);
          await t.run("UPDATE bookings SET pay_method='paymob' WHERE id=?", [b.id]);
        }
      });
      return send(res, 200, await detail(user, await bkRow(b.id))), true;
    }
    if (m === 'POST' && sub === 'demo-pay') {   // دفع تجريبي: يؤكد الحجز بدون أي خصم (يعمل فقط عندما لا توجد وسيلة دفع حقيقية)
      const b = await ownBooking(user, mm[1]); if (b.user_id !== user.id) throw new HttpError(403, 'غير مصرّح');
      await readBody(req, 1000);
      if (b.status === 'confirmed') return send(res, 200, await detail(user, await bkRow(b.id))), true;
      if (b.status !== 'pending_payment' || !b.hold_expires_at || b.hold_expires_at <= now()) throw new HttpError(409, 'انتهت مهلة الدفع وتم تحرير الموعد');
      if (!methodsOf(await stadiumRow(b.stadium_id)).demo) throw new HttpError(409, 'الدفع التجريبي غير متاح');
      await db.run("UPDATE bookings SET status='confirmed', pay_method='demo', hold_expires_at=NULL WHERE id=? AND status='pending_payment'", [b.id]);
      return send(res, 200, await detail(user, await bkRow(b.id))), true;
    }
    if (m === 'POST' && sub === 'submit') {
      const b = await ownBooking(user, mm[1]); if (b.user_id !== user.id) throw new HttpError(403, 'غير مصرّح');
      if (limited('msub:' + user.id, 12, 3600000)) throw new HttpError(429, 'محاولات كثيرة، حاول لاحقًا');
      const body = await readBody(req, 4400000);
      if (b.status !== 'pending_payment' || !b.hold_expires_at || b.hold_expires_at <= now()) throw new HttpError(409, 'انتهت مهلة الدفع وتم تحرير الموعد');
      const cur = await mrow(b.id); if (!cur || !cur.method || !['awaiting', 'submitted'].includes(cur.status)) throw bad('اختر وسيلة الدفع أولًا', 'method');
      const ref = typeof body.reference === 'string' ? body.reference.trim() : '';
      if (!/^[\p{L}\p{N} _./#-]{4,40}$/u.test(ref)) throw bad('أدخل رقم عملية التحويل (4 إلى 40 حرفًا أو رقمًا)', 'reference');
      let file = cur.receipt_file, oldFile = null;
      if (body.receipt) {
        const r = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.receipt)); if (!r) throw bad('صورة الإيصال يجب أن تكون JPG أو PNG', 'receipt');
        const buf = Buffer.from(r[2], 'base64'); if (buf.length > 3 * 1024 * 1024) throw new HttpError(413, 'صورة الإيصال كبيرة (الحد 3 ميجابايت)', 'receipt');
        const okMagic = r[1] === 'jpeg' ? (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) : (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
        if (!okMagic) throw bad('ملف الصورة غير صالح', 'receipt');
        const name = crypto.randomBytes(14).toString('hex') + (r[1] === 'jpeg' ? '.jpg' : '.png');
        await storage.put('receipts/' + name, buf, r[1] === 'jpeg' ? 'image/jpeg' : 'image/png', { filename: typeof body.receiptName === 'string' ? body.receiptName.slice(0, 200) : null });
        oldFile = file; file = name;
      }
      const hold = holdUntil(b.date, b.hour, REVIEW_MIN());
      await db.tx(async (t) => {
        await t.run("UPDATE manual_payments SET status='submitted', sender_ref=?, receipt_file=?, submitted_at=?, updated_at=? WHERE id=? AND status IN('awaiting','submitted')", [ref, file, now(), now(), cur.id]);
        await t.run("UPDATE bookings SET hold_expires_at=? WHERE id=? AND status='pending_payment'", [hold, b.id]);
      });
      if (oldFile) storage.del('receipts/' + require('path').basename(oldFile)).catch(() => {});
      return send(res, 200, await detail(user, await bkRow(b.id))), true;
    }
    return false;
  }

  /* ---------- طابور المالك/المسؤول ---------- */
  async function queueFor(ownerId) {
    await expireHolds();
    const sql = `SELECT b.*, s.name stadium_name, m.method pm, m.status ms, m.sender_ref ref, m.receipt_file rf, m.submitted_at sub, m.amount amt, m.id mid FROM manual_payments m
      JOIN bookings b ON b.id=m.booking_id JOIN stadiums s ON s.id=b.stadium_id
      WHERE (b.status='pending_payment' AND m.status IN('awaiting','submitted') OR (m.status='expired' AND m.sender_ref<>'' AND m.created_at>?)) ${ownerId ? 'AND s.owner_id=?' : ''}
      ORDER BY COALESCE(m.submitted_at, m.created_at) ASC`;
    const rows = await db.q(sql, [now() - 7 * 86400000].concat(ownerId ? [ownerId] : []));
    return rows.map(r => ({
      bookingId: r.id, stadiumName: r.stadium_name, name: r.name, phone: r.phone, date: r.date, hour: r.hour, duration: r.duration, amount: r.amt, method: r.pm, methodLabel: methodLabel(r.pm),
      reference: r.ref, hasReceipt: !!r.rf, state: r.ms === 'expired' ? 'expired' : r.ms === 'submitted' ? 'submitted' : 'awaiting', submittedAt: r.sub, createdAt: r.created_at,
      holdSecondsLeft: r.status === 'pending_payment' && r.hold_expires_at ? Math.max(0, Math.ceil((r.hold_expires_at - now()) / 1000)) : 0 }));
  }
  async function refundsFor(ownerId) {
    const rows = await db.q(`SELECT b.id, b.name, b.phone, b.date, b.hour, b.refund_amount, b.refund_status, b.pay_method, b.user_id, s.name stadium_name, s.owner_id,
      (SELECT 1 FROM manual_payments m WHERE m.booking_id=b.id AND m.status='paid') manual
      FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE b.refund_status='owed' ${ownerId ? 'AND s.owner_id=?' : ''} ORDER BY b.created_at ASC`, (ownerId ? [ownerId] : []));
    return rows.map(r => ({ bookingId: r.id, stadiumName: r.stadium_name, name: r.name, phone: r.phone, date: r.date, hour: r.hour, amount: r.refund_amount, method: r.manual ? (r.pay_method || 'manual') : 'paymob', manual: !!r.manual }));
  }
  const decidable = async (u, bid, t) => {
    const x = t || db;
    const b = await x.one('SELECT * FROM bookings WHERE id=?', [bid]), s = b && await x.one('SELECT * FROM stadiums WHERE id=?', [b.stadium_id]);
    if (!b || !s || (u.role === 'owner' && s.owner_id !== u.id)) throw new HttpError(404, 'الحجز غير موجود');
    return b;
  };
  async function claimSlots(b, t) {
    const x = t || db;
    if (await x.one('SELECT 1 x FROM stadium_blocks WHERE stadium_id=? AND date=? AND hour_from<? AND hour_to>?', [b.stadium_id, b.date, b.hour + b.duration, b.hour])) return false;
    for (let k = 0; k < b.duration; k++) {
      try { await x.run('INSERT INTO booking_slots(stadium_id,date,hour,booking_id) VALUES(?,?,?,?)', [b.stadium_id, b.date, b.hour + k, b.id]); }
      catch (e) { if (e.code === 'ER_DUP_ENTRY' || /UNIQUE|PRIMARY|DUP/.test(e.message)) return false; throw e; }
    }
    return true;
  }
  /* إشعار اللاعب بعد قرار صاحب الملعب على الدفع (تأكيد أو رفض) — لا يوقف القرار لو فشل */
  async function notifyDecision(bid, kind) {
    try {
      if (!d.notify) return;
      const info = await db.one('SELECT b.user_id,b.date,b.hour,s.name stadium FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE b.id=?', [bid]);
      if (!info) return;
      const when = info.date + ' الساعة ' + info.hour + ':00', base = d.appUrl ? d.appUrl() : '';
      if (kind === 'confirmed') {
        await d.notify.add({ userId: info.user_id, type: 'booking_confirmed', title: 'تم تأكيد حجزك', body: 'ملعب ' + info.stadium + ' — ' + when, link: '/my-booking', ref: 'booking:' + bid + ':confirmed' });
        await d.notify.emailTo(info.user_id, { title: 'تم تأكيد حجزك', lines: ['ملعب ' + info.stadium + ' — ' + when + '.', 'رقم الحجز: ' + bid], cta: 'افتح حجوزاتي', link: base + '/my-booking' });
      } else {
        await d.notify.add({ userId: info.user_id, type: 'payment_rejected', title: 'تم رفض الدفع وإلغاء الحجز', body: 'ملعب ' + info.stadium + ' — ' + when, link: '/my-booking', ref: 'booking:' + bid + ':rejected' });
        await d.notify.emailTo(info.user_id, { title: 'تم رفض الدفع وإلغاء الحجز', lines: ['ملعب ' + info.stadium + ' — ' + when + '.', 'الموعد اتحرر، وتقدر تحجز تاني في أي وقت.'], cta: 'افتح حجوزاتي', link: base + '/my-booking' });
      }
    } catch (e) { console.error('[إشعارات] قرار الدفع:', e && e.message); }
  }

  async function confirmPayment(u, bid) {
    await expireHolds();
    const out = await db.tx(async (t) => {
      const b = await decidable(u, bid, t), p = await t.one('SELECT * FROM manual_payments WHERE booking_id=?', [b.id]);
      if (!p) throw new HttpError(409, 'هذا الحجز لا يحتاج دفعًا يدويًا');
      if (b.status === 'confirmed' && p.status === 'paid') return { ok: true, already: true };   // تأكيد مكرر: لا أثر
      if (!p.method) throw new HttpError(409, 'العميل لم يختر وسيلة الدفع بعد');
      if (b.status === 'pending_payment' && ['awaiting', 'submitted'].includes(p.status)) { /* الموعد ما زال محجوزًا */ }
      else if (b.status === 'expired' && p.status === 'expired') {   // انتهت المهلة بعد إرسال مرجع: نعيد الحجز فقط إن كان الموعد فارغًا
        if (wall(b.date, b.hour) <= cairoNow().wall) throw new HttpError(409, 'انتهى موعد الحجز');
        if (!(await claimSlots(b, t))) throw new HttpError(409, 'الموعد لم يعد متاحًا لأنه حُجز لعميل آخر. أعد المبلغ للعميل مباشرة');
      } else throw new HttpError(409, 'لا يمكن تأكيد هذا الحجز في حالته الحالية');
      await t.run("UPDATE bookings SET status='confirmed', pay_method=?, paid_at=?, hold_expires_at=NULL WHERE id=?", [p.method, now(), b.id]);
      await t.run("UPDATE manual_payments SET status='paid', decided_by=?, decided_at=?, updated_at=? WHERE id=?", [u.id, now(), now(), p.id]);
      return { ok: true };
    });
    if (!out.already) await notifyDecision(bid, 'confirmed');
    return out;
  }
  async function rejectPayment(u, bid, reasonRaw) {
    const reason = typeof reasonRaw === 'string' ? reasonRaw.trim().slice(0, 200) : '';
    if (reason.length < 3) throw bad('اكتب سبب الرفض', 'reason');
    await expireHolds();
    await db.tx(async (t) => {
      const b = await decidable(u, bid, t), p = await t.one('SELECT * FROM manual_payments WHERE booking_id=?', [b.id]);
      if (!p || b.status !== 'pending_payment' || !['awaiting', 'submitted'].includes(p.status)) throw new HttpError(409, 'لا يمكن رفض هذا الحجز في حالته الحالية');
      await t.run("UPDATE bookings SET status='cancelled', cancelled_at=?, cancelled_by=?, cancel_reason=?, hold_expires_at=NULL WHERE id=?", [now(), u.role, 'رُفض الدفع: ' + reason, b.id]);
      await t.run('DELETE FROM booking_slots WHERE booking_id=?', [b.id]);   // يُحرَّر الموعد فورًا
      await t.run("UPDATE manual_payments SET status='rejected', reject_reason=?, decided_by=?, decided_at=?, updated_at=? WHERE id=?", [reason, u.id, now(), now(), p.id]);
    });
    await notifyDecision(bid, 'rejected');
    return { ok: true };
  }
  async function markRefunded(u, bid) {
    const b = await decidable(u, bid);
    if (b.refund_status !== 'owed') throw new HttpError(409, 'لا يوجد استرداد مستحق');
    const manual = !!(await db.one("SELECT 1 x FROM manual_payments WHERE booking_id=? AND status='paid'", [b.id]));
    if (!manual && u.role !== 'admin') throw new HttpError(403, 'حجز مدفوع عبر Paymob: يُسترد من لوحة Paymob بواسطة إدارة المنصة');
    await db.run("UPDATE bookings SET refund_status='refunded' WHERE id=?", [b.id]);
    return { ok: true };
  }

  /* ---------- إعدادات الدفع للملعب ---------- */
  const mobile = v => /^(\+?20|0020|0)?1[0125]\d{8}$/.test(v);
  const norm = v => '0' + v.replace(/^(\+?20|0020)/, '').replace(/^0/, '');
  async function saveSettings(s, body) {
    const o = {};
    const one = (kind, re) => {
      const b = body[kind]; if (b === undefined) return;
      if (!b || typeof b !== 'object') throw bad('بيانات غير صالحة', kind);
      let num = typeof b.number === 'string' ? b.number.replace(/[\s-]/g, '') : '', on = b.on ? 1 : 0;
      if (num.length > 40) throw bad('الرقم طويل جدًا', kind);
      if (num) {
        if (kind === 'vodafone') { if (!mobile(num)) throw bad('أدخل رقم محفظة موبايل مصري صحيح (010 أو 011 أو 012 أو 015 ثم 8 أرقام)', kind); num = norm(num); }
        else if (mobile(num)) num = norm(num);
        else if (!/^[A-Za-z0-9._-]{3,30}@[A-Za-z]{3,15}$/.test(num)) throw bad('أدخل رقم موبايل مصري أو عنوان InstaPay مثل name@instapay', kind);
      } else if (on) throw bad('أدخل الرقم أولًا قبل التفعيل', kind);
      o[kind + '_number'] = num; o[kind + '_on'] = on;
    };
    one('instapay'); one('vodafone');
    if (body.paymob !== undefined) { if (!body.paymob || typeof body.paymob !== 'object') throw bad('بيانات غير صالحة', 'paymob'); o.paymob_on = body.paymob.on ? 1 : 0; }
    const keys = Object.keys(o); if (!keys.length) throw bad('لا توجد بيانات للتحديث');
    await db.run('UPDATE stadiums SET ' + keys.map(k => k + '=?').join(',') + ', updated_at=? WHERE id=?', [...keys.map(k => o[k]), now(), s.id]);
    return stadiumRow(s.id);
  }

  /* مسارات المالك والمسؤول (تُستدعى بعد needRole في server.js) */
  async function roleRoute(req, res, url, user) {
    const m = req.method, p = url.pathname, role = user.role; let mm;
    const ownerId = role === 'owner' ? user.id : null;
    if (m === 'GET' && p === '/api/' + role + '/payments') return send(res, 200, { queue: await queueFor(ownerId), refunds: await refundsFor(ownerId) }), true;
    if (m === 'POST' && (mm = p.match(new RegExp('^/api/' + role + '/payments/(BK-[A-F0-9]+)/(confirm|reject)$')))) {
      if (mm[2] === 'confirm') { await readBody(req, 1000); return send(res, 200, await confirmPayment(user, mm[1])), true; }
      const b = await readBody(req, 2000); return send(res, 200, await rejectPayment(user, mm[1], b.reason)), true;
    }
    if (m === 'POST' && (mm = p.match(new RegExp('^/api/' + role + '/bookings/(BK-[A-F0-9]+)/refunded$')))) { await readBody(req, 1000); return send(res, 200, await markRefunded(user, mm[1])), true; }
    if (m === 'PUT' && (mm = p.match(new RegExp('^/api/' + role + '/stadiums/(s?[a-z0-9]+)/payment$')))) {
      const s = await stadiumRow(mm[1]); if (!s || (ownerId && s.owner_id !== ownerId)) throw new HttpError(404, 'الملعب غير موجود');
      const b = await readBody(req, 3000), r = await saveSettings(s, b);
      return send(res, 200, { stadium: Object.assign(stadiumOut(r), cfgOut(r)) }), true;
    }
    return false;
  }

  return { route, roleRoute, expireHolds, methodsOf, payRequired, initialHold, recordRefund, onCancelUnpaid, cfgOut, METHODS };
};
