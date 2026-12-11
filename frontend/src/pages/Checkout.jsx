import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../services/api';
import { useI18n } from '../context/I18nContext';
import { useStore } from '../context/StoreContext';
import { useUI } from '../context/UIContext';
import { BookingSummary, PayState, mmss, useCountdown, useDetail } from '../components/PaymentParts';
import { money } from '../utils/format';

/* صفحة الدفع: ثلاث وسائل يفعّل المالك ما يشاء منها لكل ملعب (Paymob / InstaPay / فودافون كاش). كل البيانات والمبلغ والحالة من الخادم؛
   الصفحة لا تقرر "مدفوع" أبدًا. Paymob: يُحوَّل العميل لصفحتهم المستضافة. اليدوي: يحوّل المبلغ ويرسل رقم العملية والمالك يؤكد. */
const ICON = { paymob: 'fa-regular fa-credit-card', instapay: 'fa-solid fa-bolt', vodafone: 'fa-solid fa-mobile-screen-button', demo: 'fa-solid fa-flask' };
export const shrink = file => new Promise((res, rej) => {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return rej(new Error('الصورة يجب أن تكون JPG أو PNG'));
  const fr = new FileReader(); fr.onerror = () => rej(new Error('ملف الصورة غير صالح'));
  fr.onload = () => { const img = new Image(); img.onerror = () => rej(new Error('ملف الصورة غير صالح'));
    img.onload = () => { const k = Math.min(1, 1400 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); res(c.toDataURL('image/jpeg', 0.82)); };
    img.src = fr.result; };
  fr.readAsDataURL(file);
});

export default function Checkout() {
  const { bookingId } = useParams();
  const { t } = useI18n(), store = useStore(), { toast } = useUI(), nav = useNavigate();
  const me = store.me, [sp] = useSearchParams(), { pathname, search } = useLocation();
  const guestKey = sp.get('k') || '', next = pathname + search;
  /* حجز بدون حساب: بعد تسجيل الدخول يُحوَّل الحجز (ودفعاته) إلى حساب اللاعب، وبعدها تمشي صفحة الدفع العادية */
  const [claim, setClaim] = useState(guestKey ? 'wait' : 'none'), [claimMsg, setClaimMsg] = useState('');
  useEffect(() => {
    if (!guestKey || !me) return;
    let alive = true;
    api('POST', '/api/bookings/' + encodeURIComponent(bookingId) + '/claim', { k: guestKey })
      .then(() => { if (alive) setClaim('done'); })
      .catch(e => { if (alive) { setClaim('err'); setClaimMsg(e.message); } });
    return () => { alive = false; };
  }, [guestKey, me, bookingId]);
  const { loading, error, status, data, load } = useDetail(me && claim !== 'wait' ? '/api/payments/booking/' + encodeURIComponent(bookingId) : '');
  const [busy, setBusy] = useState(false), [err, setErr] = useState(''), [ask, setAsk] = useState(false), [ref, setRef] = useState(''), [file, setFile] = useState(null);
  const left = useCountdown(data ? data.holdSecondsLeft : 0, () => load().catch(() => {}));
  const wrap = body => <div className="page-wrap mid"><p className="section-label">Checkout</p><h1 className="section-title" style={{ fontSize: '2rem', marginBottom: '24px' }}>{t('إتمام الدفع')}</h1>{body}</div>;
  if (!me) {   // زائر بدون حساب: ياخد ملخص الحجز ووسائل الدفع، وتسجيل الدخول مطلوب للدفع فقط
    if (!guestKey) return <Navigate replace to={'/login?next=' + encodeURIComponent(next)} />;
    return wrap(<GuestPay bookingId={bookingId} guestKey={guestKey} next={next} />);
  }
  if (claim === 'wait') return wrap(<PayState loading />);
  if (claim === 'err') return wrap(<div className="panel pay-center"><div className="big pay-ico bad"><i className="fa-solid fa-circle-exclamation"></i></div><h2>{t('تعذّر تحميل البيانات')}</h2><p className="hint">{t(claimMsg)}</p></div>);
  if (loading || error || !data) return wrap(<PayState loading={loading} error={error} status={status} />);
  const { booking: b, payment: pm } = data, mn = data.manual, methods = data.methods || {}, keys = Object.keys(methods);
  const confirmed = b.status === 'confirmed', cancelled = b.status === 'cancelled', submitted = !!mn && mn.status === 'submitted', p = mn,
    chosen = mn && ['awaiting', 'submitted'].includes(mn.status) && mn.method && methods[mn.method] ? mn.method : (b.payMethod === 'paymob' && methods.paymob ? 'paymob' : (methods.demo ? 'demo' : ''));

  const act = async fn => { if (busy) return; setBusy(true); setErr(''); try { await fn(); } catch (e) { setErr(e.message); load().catch(() => {}); } setBusy(false); };
  const pick = m => act(async () => { await api('POST', '/api/payments/booking/' + encodeURIComponent(b.id) + '/method', { method: m }); await load(); });
  const submit = e => { e.preventDefault(); act(async () => {
    if (ref.trim().length < 4) throw new Error('أدخل رقم عملية التحويل');
    const receipt = file ? await shrink(file) : undefined;
    await api('POST', '/api/payments/booking/' + encodeURIComponent(b.id) + '/submit', { reference: ref.trim(), receipt, receiptName: file ? file.name : undefined });
    toast('تم إرسال بيانات التحويل. بانتظار تأكيد المالك'); store.refresh(); await load();
  }); };
  const copy = async v => { try { await navigator.clipboard.writeText(v); toast('تم النسخ'); } catch (_) { toast('انسخ يدويًا: ' + v); } };
  const cancelBooking = async () => { setAsk(false); try { await api('POST', '/api/bookings/' + encodeURIComponent(b.id) + '/cancel'); await store.refresh(); toast('تم إلغاء الحجز'); nav('/my-booking'); } catch (e) { setErr(e.message); } };
  async function payNow() {
    if (busy) return; setBusy(true); setErr('');
    try { const r = await api('POST', '/api/payments/checkout', { bookingId: b.id }); window.location.assign(r.checkoutUrl); }   // المبلغ يحسبه الخادم؛ البطاقة لا تمر بموقعنا
    catch (e) { setErr(e.message); setBusy(false); load().catch(() => {}); }
  }

  const demoPay = () => act(async () => { await api('POST', '/api/payments/booking/' + encodeURIComponent(b.id) + '/demo-pay', {}); toast('تم الدفع التجريبي وتأكيد الحجز'); store.refresh(); await load(); });
  let aside;
  if (confirmed) aside = <><div className="pay-state ok"><i className="fa-solid fa-circle-check"></i><h3>{t('تم استلام الدفع وتأكيد حجزك')}</h3><p className="hint">{t('نراك في الملعب!')}</p></div><Link className="btn-primary btn-block" to={pm && pm.status === 'paid' ? '/payment/success/' + pm.id : '/my-booking'}>{t(pm && pm.status === 'paid' ? 'عرض تفاصيل الدفع' : 'حجوزاتي')}</Link></>;
  else if (cancelled) aside = <><div className="pay-state bad"><i className="fa-solid fa-circle-xmark"></i><h3>{t('هذا الحجز ملغي')}</h3><p className="hint" data-no-i18n>{t(b.cancelReason || 'تم إلغاء الحجز')}</p></div>
    <Link className="btn-primary btn-block" to={'/booking?stadium=' + encodeURIComponent(data.stadium.id)}>{t('احجز موعدًا جديدًا')}</Link></>;
  else if (submitted) aside = <>
    <div className="pay-state wait"><i className="fa-regular fa-hourglass-half"></i><h3>{t('بانتظار تأكيد المالك')}</h3>
      <p className="hint">{t('وصلت بيانات التحويل. سيؤكد المالك الاستلام ويتحوّل الحجز إلى مؤكد. الموعد محجوز لك خلال هذه المدة.')}</p></div>
    <dl className="pay-dl pay-mini"><dt>{t('وسيلة الدفع')}</dt><dd>{t(mn.methodLabel)}</dd><dt>{t('رقم العملية')}</dt><dd><code className="pay-ref" data-no-i18n>{mn.reference}</code></dd>
      <dt>{t('إيصال')}</dt><dd>{mn.hasReceipt ? <a href={'/api/payments/booking/' + encodeURIComponent(b.id) + '/receipt'} target="_blank" rel="noreferrer">{t('عرض الصورة')}</a> : '—'}</dd></dl>
    <button className="pay-link" type="button" disabled={busy} onClick={() => setAsk(true)}>{t('إلغاء الحجز')}</button></>;
  else if (mn && mn.status === 'rejected') aside = <><div className="pay-state bad"><i className="fa-solid fa-circle-xmark"></i><h3>{t('رفض المالك التحويل')}</h3><p className="hint" data-no-i18n>{mn.rejectReason}</p></div>
    <Link className="btn-primary btn-block" to={'/booking?stadium=' + encodeURIComponent(data.stadium.id)}>{t('احجز موعدًا جديدًا')}</Link></>;
  else if (!data.canPay) aside = <><div className="pay-state bad"><i className="fa-regular fa-clock"></i><h3>{t('انتهت مهلة الدفع')}</h3><p className="hint">{t('تم تحرير الموعد. احجز موعدًا جديدًا.')}</p></div>
    <Link className="btn-primary btn-block" to={'/booking?stadium=' + encodeURIComponent(data.stadium.id)}>{t('احجز موعدًا جديدًا')}</Link></>;
  else if (!keys.length) aside = <p className="hint warn">{t('لا توجد وسيلة دفع متاحة لهذا الملعب الآن. تواصل مع المالك.')}</p>;
  else aside = <>
    <p className="pay-step"><b>1</b> {t('اختر وسيلة الدفع')}</p>
    <div className="pay-methods">{keys.map(k => <button type="button" key={k} disabled={busy} className={'pay-method' + (chosen === k ? ' on' : '')} onClick={() => pick(k)} aria-pressed={chosen === k}><i className={ICON[k]}></i><span>{t(methods[k].label)}</span></button>)}</div>
    {chosen === 'paymob' && <>
      <p className="pay-step"><b>2</b> {t('ادفع على صفحة Paymob الآمنة')}</p>
      <button className="btn-primary btn-block pay-btn" type="button" id="payNow" disabled={busy} aria-busy={busy} onClick={payNow}>
        {busy ? <><span className="pay-spinner sm" aria-hidden="true"></span>{t('جاري تحويلك لصفحة الدفع...')}</> : <><i className="fa-solid fa-lock"></i>{' '}{t('ادفع الآن')} · {money(b.price)}</>}</button>
      <p className="hint pay-secure"><i className="fa-solid fa-shield-halved"></i> {t('الدفع يتم على صفحة Paymob الآمنة. لا نطّلع على بيانات بطاقتك ولا نحفظها.')}</p></>}
    {chosen === 'demo' && <>
      <div className="hint warn pay-test"><i className="fa-solid fa-flask"></i> {t('وضع تجريبي: لم يتم ربط وسيلة دفع حقيقية بعد. الضغط على الزر يؤكد الحجز بدون خصم أي مبلغ.')}</div>
      <button className="btn-primary btn-block pay-btn" type="button" id="demoPay" disabled={busy} aria-busy={busy} onClick={demoPay}><i className="fa-solid fa-lock"></i>{' '}{t('ادفع الآن')} · {money(b.price)}</button></>}
    {chosen && chosen !== 'paymob' && chosen !== 'demo' && <>
      <p className="pay-step"><b>2</b> {t('حوّل المبلغ بالضبط')}</p>
      <div className="pay-dest">
        <div className="pay-row"><span>{t('المبلغ')}</span><b className="mono">{money(b.price)}</b></div>
        <div className="pay-row"><span>{t(methods[chosen].label)}</span><button type="button" className="pay-copy" onClick={() => copy(methods[chosen].number)}><b className="mono" dir="ltr" data-no-i18n>{methods[chosen].number}</b> <i className="fa-regular fa-copy"></i></button></div>
        <div className="pay-row"><span>{t('رقم الحجز (اكتبه في ملاحظة التحويل)')}</span><button type="button" className="pay-copy" onClick={() => copy(b.id)}><b className="mono" dir="ltr">{b.id}</b> <i className="fa-regular fa-copy"></i></button></div>
      </div>
      <form onSubmit={submit} noValidate>
        <p className="pay-step"><b>3</b> {t('أرسل بيانات التحويل')}</p>
        <label className="pay-label" htmlFor="payRef">{t('رقم عملية التحويل')}</label>
        <input id="payRef" className="pay-input" dir="ltr" maxLength={40} value={ref} onChange={e => setRef(e.target.value)} placeholder="مثال: 123456789012" autoComplete="off" />
        <label className="pay-label" htmlFor="payFile">{t('صورة الإيصال (اختياري)')}</label>
        <input id="payFile" className="pay-input" type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setFile(e.target.files[0] || null)} />
        {err && <div className="field-error pay-error" role="alert">{t(err)}</div>}
        <button className="btn-primary btn-block pay-btn" type="submit" disabled={busy} aria-busy={busy}>{busy ? t('جاري الإرسال...') : <><i className="fa-solid fa-paper-plane"></i>{' '}{t('أرسلت التحويل')}</>}</button>
        <p className="hint pay-secure"><i className="fa-solid fa-shield-halved"></i> {t('لا يتأكد الحجز إلا بعد أن يؤكد المالك استلام المبلغ.')}</p>
      </form>
    </>}
    <button className="pay-link" type="button" disabled={busy} onClick={() => setAsk(true)}>{t('إلغاء الحجز')}</button></>;

  return (
    <>
      {wrap(<>
        {data.testMode && chosen === 'paymob' && !confirmed && <div className="hint warn pay-test"><i className="fa-solid fa-flask"></i> {t('وضع تجريبي (Sandbox): لن يتم خصم أي مبلغ حقيقي. استخدم بطاقة اختبار من Paymob.')}</div>}
        {b.status === 'pending_payment' && data.holdSecondsLeft > 0 && <div className="pay-hold"><i className="fa-regular fa-clock"></i> {t('الموعد محجوز لك لمدة')} <b className="mono">{mmss(left)}</b> {t(submitted ? 'لمراجعة المالك' : 'لإرسال التحويل')}</div>}
        <div className="book-layout pay-layout">
          <BookingSummary d={data} />
          <aside className="panel summary pay-aside">
            <h3>{t('الدفع')}</h3>
            <div className="total"><span>{t('المبلغ المطلوب')}</span><b>{money(b.price)}</b></div>
            {err && (confirmed || cancelled || submitted || !chosen) && <div className="field-error pay-error" role="alert">{t(err)}</div>}
            {aside}
          </aside>
        </div>
      </>)}
      <div className={'modal-overlay' + (ask ? ' open' : '')}><div className="modal" role="dialog" aria-modal="true"><h3>{t('إلغاء الحجز؟')}</h3><p className="hint">{t('سيتم تحرير الموعد. إذا حوّلت المبلغ فتواصل مع المالك لاسترداده.')}</p>
        <div className="modal-actions"><button className="btn-cancel" type="button" onClick={() => setAsk(false)}>{t('تراجع')}</button><button className="btn-confirm" type="button" onClick={cancelBooking}>{t('نعم، ألغِ الحجز')}</button></div></div></div>
    </>
  );
}

/* صفحة الدفع لزائر بدون حساب: ملخص الحجز ووسائل الدفع، وتسجيل الدخول مطلوب لإتمام الدفع فقط.
   كل البيانات من الخادم (‎/api/bookings/guest/:id?k=...) ولا نثق بأي شيء في عنوان الصفحة. */
function GuestPay({ bookingId, guestKey, next }) {
  const { t } = useI18n();
  const [s, setS] = useState({ loading: true, error: '', data: null });
  useEffect(() => {
    let alive = true;
    api('GET', '/api/bookings/guest/' + encodeURIComponent(bookingId) + '?k=' + encodeURIComponent(guestKey))
      .then(d => { if (alive) setS({ loading: false, error: '', data: d }); })
      .catch(e => { if (alive) setS({ loading: false, error: e.message, data: null }); });
    return () => { alive = false; };
  }, [bookingId, guestKey]);
  const left = useCountdown(s.data ? s.data.holdSecondsLeft : 0, () => window.location.reload());
  if (s.loading || s.error || !s.data) return <PayState loading={s.loading} error={s.error} status={s.error ? 404 : 0} />;
  const d = s.data, to = '/login?next=' + encodeURIComponent(next), su = '/register?next=' + encodeURIComponent(next), keys = Object.keys(d.methods || {}), expired = !(d.holdSecondsLeft > 0);
  return (<>
    <div className="hint warn pay-test"><i className="fa-solid fa-lock"></i> {t('اختيارك محفوظ. سجّل الدخول أو أنشئ حسابًا لإتمام الدفع — الموعد محجوز لك مؤقتًا.')}</div>
    <div className="book-layout pay-layout">
      <BookingSummary d={d} />
      <aside className="panel summary pay-aside">
        <h3>{t('الدفع')}</h3>
        <div className="total"><span>{t('المبلغ المطلوب')}</span><b>{money(d.booking.price)}</b></div>
        {d.holdSecondsLeft > 0 && <p className="pay-hold"><i className="fa-regular fa-clock"></i> {t('الموعد محجوز لك لمدة')} <b className="mono">{mmss(left)}</b></p>}
        {!expired && keys.length > 0 && <div className="pay-methods">{keys.map(k => <span key={k} className="pay-method on" aria-disabled="true"><i className={ICON[k]}></i><span>{t(d.methods[k].label)}</span></span>)}</div>}
        {expired ? <>
          <div className="pay-state bad"><i className="fa-regular fa-clock"></i><h3>{t('انتهت مهلة الدفع')}</h3><p className="hint">{t('تم تحرير الموعد. احجز موعدًا جديدًا.')}</p></div>
          <Link className="btn-primary btn-block" to={'/booking?stadium=' + encodeURIComponent(d.booking.stadiumId)}>{t('احجز موعدًا جديدًا')}</Link>
        </> : <>
          <Link className="btn-primary btn-block" to={to}>{t('تسجيل الدخول لإتمام الدفع')}</Link>
          <Link className="btn-secondary btn-block" to={su} style={{ marginTop: '8px' }}>{t('إنشاء حساب جديد')}</Link>
          <p className="hint pay-secure"><i className="fa-solid fa-shield-halved"></i> {t('الدفع يتم على صفحة Paymob الآمنة. لا نطّلع على بيانات بطاقتك ولا نحفظها.')}</p>
        </>}
      </aside>
    </div>
  </>);
}
