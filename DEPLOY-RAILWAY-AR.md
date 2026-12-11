# النشر على Railway — تحديث تعديلات مراجعة Paymob (ديسمبر 2026)

الموقع الحالي: https://3alm-elshabab.up.railway.app — نفس المشروع، مفيش تغيير في قاعدة البيانات ولا في شكل الموقع.

---

## 1) الملفات اللي اتغيرت

**ملفات جديدة**
- `frontend/src/site.js` — بيانات التواصل في مكان واحد (بريد + رقمين + عنوان).
- `frontend/src/components/SiteContact.jsx` — عرض بيانات التواصل في الفوتر والصفحات.
- `frontend/src/pages/RefundPolicy.jsx` — صفحة سياسة الاسترداد الجديدة.

**ملفات معدّلة — الواجهة**
- `frontend/src/App.jsx` (مسار `/refund-policy`)
- `frontend/src/layouts/MainLayout.jsx` (الفوتر + الحجز بدون حساب)
- `frontend/src/pages/Terms.jsx`، `Privacy.jsx`، `Contact.jsx`
- `frontend/src/pages/Booking.jsx` (حجز بدون حساب)
- `frontend/src/pages/Checkout.jsx` (صفحة دفع للزائر + رسالة الوضع التجريبي)
- `frontend/src/components/PaymentParts.jsx`
- `frontend/src/i18n/dictionary.js` (ترجمات النصوص الجديدة)
- `frontend/src/styles/pages.css`
- `frontend/dist/` (نسخة مبنية جديدة — اختيارية، Railway بيبني بنفسه)

**ملفات معدّلة — الخادم**
- `server/server.js` (حساب الزائر + مسارات الحجز بدون حساب + إحصائية اللاعبين)
- `server/payments.js` (مفتاح `PAYMENT_MODE` الواحد)
- `server/manual.js` (الدفع التجريبي مربوط بالوضع)

**ملفات معدّلة — إعدادات وصفحات قديمة**
- `.env.example` (شرح `PAYMENT_MODE`)
- `public/*.html` (فوتر الصفحات القديمة: نفس البريد والرقمين والعنوان)

---

## 2) ارفع الكود على GitHub

1. افتح مستودع المشروع على GitHub.
2. **Add file → Upload files**.
3. اسحب الملفات والمجلدات اللي في القائمة فوق **بنفس مساراتها**.
   - أسهل بديل: ارفع المشروع كله ما عدا `node_modules` و `frontend/node_modules` و `.env`.
4. **Commit changes**.

Railway بينشر تلقائيًا بعد أي commit على الفرع المتصل (`main`).

---

## 3) متغيرات البيئة في Railway

**Settings → Variables**

| المتغير | القيمة |
|---|---|
| `PAYMENT_MODE` | `sandbox` — **جديد، ضيفه** |
| `APP_URL` | `https://3alm-elshabab.up.railway.app` |
| `COOKIE_SECURE` | `1` |
| `TRUST_PROXY` | `1` |
| `DATABASE_URL` | زي ما هو (متغيّرش) |
| `PAYMENTS_ENABLED` | `0` لحد ما مفاتيح Paymob تيجي |
| `PAYMOB_ALLOW_LIVE` | **امسحه لو موجود** (مش مستخدم خلاص) |

`PAYMENT_MODE=sandbox` معناه: مفاتيح اختبار بس، الدفع التجريبي شغال، ورسالة «وضع تجريبي» بتظهر في صفحة الدفع.
لما تحوّل `live`: مفاتيح الإنتاج بس، ومفيش دفع تجريبي ومفيش رسالة — لوحدهم.

---

## 4) إعدادات الخدمة (Settings → Build & Deploy)

- **Build Command**: `npm run build`
- **Start Command**: `npm start`
- **Root Directory**: سيبها فاضية

---

## 5) بعد النشر — اتأكد بنفسك (5 دقايق)

1. `/refund-policy` بتفتح من لينك في الفوتر.
2. `/terms` — بند «الحجز والدفع» بيتكلم عن البطاقة والمحفظة عبر Paymob، وبند «الإلغاء والاسترداد» فيه لينك للسياسة.
3. `/contact` و `/privacy` و `/terms` والفوتر فيهم **نفس** البريد `support@3almelshabab.com` والرقمين `+20 112 470 1593` و `+20 103 059 4939` والعنوان «سوهاج، مصر».
4. **من غير تسجيل دخول**: افتح `/booking` → اختار ملعب وتاريخ وموعد → «متابعة إلى الدفع» → صفحة الدفع فيها ملخص الحجز والمبلغ ووسائل الدفع وزر «تسجيل الدخول لإتمام الدفع».
5. سجّل الدخول من نفس الصفحة → الحجز يتحول لحسابك وتقدر تدفع عادي.
6. رسالة «وضع تجريبي» بتظهر في صفحة الدفع بس، وبتختفي لوحدها لما `PAYMENT_MODE=live`.

---

## 6) لما مفاتيح Paymob تيجي

1. ضيف `PAYMOB_SECRET_KEY` و `PAYMOB_PUBLIC_KEY` و `PAYMOB_INTEGRATION_ID` و `PAYMOB_HMAC_SECRET` (مفاتيح **test** الأول).
2. خلّي `PAYMENTS_ENABLED=1` و `PAYMENT_MODE=sandbox` → تجربة كاملة بالبطاقة التجريبية.
3. بعد ما المراجعة تخلص: مفاتيح **live** + `PAYMENT_MODE=live` → الرسالة والدفع التجريبي بيختفوا تلقائيًا.

---

## 7) ملاحظات

- **مفيش تغيير في قاعدة البيانات** ولا migration مطلوب. أول تشغيل بيعمل حساب اسمه `guest@3almelshabab.com` (كلمة مروره عشوائية ومحدش يقدر يدخل بيه) وبيتحمل عليه الحجوزات اللي بتتعمل بدون حساب لحد ما اللاعب يسجّل دخول، ساعتها الحجز (ودفعاته) بيتحول لحسابه.
- لو `SERVE_LEGACY=1` عندك، الصفحات القديمة في `public/` اتحدث فيها الفوتر برضه.
