'use strict';
/* إشعارات داخل الموقع + بريد للحظات المهمة فقط (تأكيد الحجز، الإلغاء، تذكير قبل المباراة).
   كل الدوال هنا «آمنة»: أي فشل في الإشعار أو البريد يُسجَّل ولا يوقف الطلب ولا الخادم.
   كل الاستعلامات async لأن قاعدة البيانات MySQL (mysql2/promise). */
module.exports = function createNotify(d) {
  const { db, now, mail } = d;
  // جداول notifications تُنشأ في db.migrate() قبل تشغيل هذا الملف.

  /* إنشاء إشعار. ref يمنع التكرار (نفس الإشعار لنفس المستخدم مرة واحدة). */
  async function add(o) {
    try {
      if (!o || !o.userId) return 0;
      const ref = String(o.ref || '').slice(0, 80);
      /* ref_key عمود عادي (مش مولّد، لأن TiDB ما بيدعمهاش): NULL لما مفيش مرجع، فالإشعارات العادية تتكرر عادي */
      const r = await db.run('INSERT IGNORE INTO notifications(user_id,type,title,body,link,ref,ref_key,created_at) VALUES(?,?,?,?,?,?,?,?)',
        [o.userId, String(o.type || 'info').slice(0, 40), String(o.title || '').slice(0, 160), String(o.body || '').slice(0, 400), String(o.link || '').slice(0, 200), ref, ref || null, now()]);
      return r.changes;
    } catch (e) { console.error('[إشعارات] تعذّر الحفظ:', e.message); return 0; }
  }

  async function unread(userId) {
    try { return (await db.one('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND read_at IS NULL', [userId])).n; } catch (e) { return 0; }
  }

  async function list(userId, o = {}) {
    const lim = Math.min(100, Math.max(1, +o.limit || 50)), off = Math.max(0, +o.offset || 0);
    try {
      const total = (await db.one('SELECT COUNT(*) n FROM notifications WHERE user_id=?', [userId])).n;
      const items = await db.q('SELECT id,type,title,body,link,read_at readAt,created_at createdAt FROM notifications WHERE user_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?', [userId, lim, off]);
      return { items, total, unread: await unread(userId) };
    } catch (e) { return { items: [], total: 0, unread: 0 }; }
  }

  /* ids = null يعني «علّم الكل كمقروء» */
  async function markRead(userId, ids) {
    try {
      if (ids == null) return (await db.run('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL', [now(), userId])).changes;
      let n = 0;
      for (const id of ids.slice(0, 200)) {
        if (!Number.isInteger(+id)) continue;
        n += (await db.run('UPDATE notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL', [now(), +id, userId])).changes;
      }
      return n;
    } catch (e) { return 0; }
  }

  /* بريد اختياري: يُرسل فقط لو الحساب مؤكَّد والبريد مُهيأ. لا ينتظر ولا يفشل الطلب. */
  async function emailTo(userId, tpl) {
    try {
      if (!mail || typeof mail.send !== 'function' || !mail.configured()) return false;
      const u = await db.one('SELECT name,email,email_verified FROM users WHERE id=?', [userId]);
      if (!u || !u.email_verified) return false;
      const t = mail.templates.notice({ name: u.name, title: tpl.title, lines: tpl.lines, cta: tpl.cta, link: tpl.link });
      Promise.resolve(mail.send(Object.assign({ to: u.email }, t))).catch(e => console.error('[إشعارات] فشل البريد:', e && e.message));
      return true;
    } catch (e) { console.error('[إشعارات] بريد:', e && e.message); return false; }
  }

  /* ---------- تذكير قبل المباراة بساعتين (وظيفة دورية، مرة واحدة لكل حجز) ---------- */
  const TICK_MS = Math.max(1000, +process.env.NOTIFY_REMINDER_MS || 300000);   // 5 دقائق افتراضيًا
  const BEFORE_MS = +process.env.NOTIFY_REMINDER_BEFORE_MS || 120 * 60000;   // «قبل المباراة بساعتين»
  const WINDOW_MS = +process.env.NOTIFY_REMINDER_WINDOW_MS || 15 * 60000;    // هامش البحث حوالين الميعاد
  let busy = false;

  async function remindOnce() {
    if (busy) return 0;
    busy = true;
    let sent = 0;
    try {
      const n = d.cairoNow();
      const tomorrow = new Date(Date.parse(n.date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
      const rows = await db.q("SELECT b.id,b.user_id,b.date,b.hour,b.duration,s.name stadium FROM bookings b JOIN stadiums s ON s.id=b.stadium_id WHERE b.status='confirmed' AND b.date IN (?,?)", [n.date, tomorrow]);
      for (const b of rows) {
        const left = d.wall(b.date, b.hour) - n.wall;
        if (left <= 0 || Math.abs(left - BEFORE_MS) > WINDOW_MS) continue;   // خارج نافذة الساعتين (±15 دقيقة)
        const when = b.date + ' الساعة ' + b.hour + ':00';
        const made = await add({ userId: b.user_id, type: 'reminder', title: 'فاضل ساعتين على مباراتك', body: 'ملعب ' + b.stadium + ' — ' + when, link: '/my-booking', ref: 'remind:' + b.id });
        if (!made) continue;   // اتذكّر قبل كده
        sent++;
        await emailTo(b.user_id, { title: 'فاضل ساعتين على مباراتك', lines: ['ملعب ' + b.stadium + ' — ' + when + '.', 'لو مش هتقدر تلعب، تقدر تلغي من صفحة «حجوزاتي» قبل الموعد.'], cta: 'افتح حجوزاتي', link: (d.appUrl ? d.appUrl() : '') + '/my-booking' });
      }
    } catch (e) { console.error('[إشعارات] التذكير الدوري:', e && e.message); }
    finally { busy = false; }
    return sent;
  }

  function start() {
    remindOnce().catch(() => {});                  // مرة عند التشغيل
    const iv = setInterval(() => { remindOnce().catch(() => {}); }, TICK_MS);
    if (iv.unref) iv.unref();                      // لا يمنع إغلاق العملية
    return iv;
  }

  return { add, unread, list, markRead, emailTo, remindOnce, start, TICK_MS };
};
