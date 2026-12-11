/* بيانات التواصل الموحّدة (بريد + موبايلات + عنوان) من مكان واحد: frontend/src/site.js.
   ContactLine للفوتر (سطر واحد)، وContactBlock للصفحات (قائمة واضحة). */
import { useI18n } from '../context/I18nContext';
import { SITE } from '../site';

export function PhoneLinks({ sep }) {
  /* dir=ltr على الحاوية يثبت ترتيب الأرقام كما هو مكتوب حتى داخل صفحة عربية (RTL) */
  return (
    <span dir="ltr" className="phones-line">
      {SITE.phones.map((p, i) => (
        <span key={p.tel}>
          {i > 0 && <span className="contact-sep"> {sep || '·'} </span>}
          <a href={'tel:' + p.tel}>{p.display}</a>
        </span>
      ))}
    </span>
  );
}

export function ContactLine() {
  const { EN } = useI18n();
  return (
    <span className="contact-line">
      <a href={'mailto:' + SITE.email} dir="ltr">{SITE.email}</a>
      <span className="contact-sep"> · </span>
      <PhoneLinks sep="·" />
      <span className="contact-sep"> · </span>
      <span>{EN ? SITE.address.en : SITE.address.ar}</span>
    </span>
  );
}

export function ContactBlock({ id }) {
  const { t, EN } = useI18n();
  return (
    <ul className="contact-list" id={id}>
      <li><i className="fa-regular fa-envelope"></i><span>{t('البريد الإلكتروني')}: </span><a href={'mailto:' + SITE.email} dir="ltr">{SITE.email}</a></li>
      <li><i className="fa-solid fa-mobile-screen-button"></i><span>{t('الموبايل')}: </span><PhoneLinks sep="·" /></li>
      <li><i className="fa-solid fa-location-dot"></i><span>{t('العنوان')}: </span><span>{EN ? SITE.address.en : SITE.address.ar}</span></li>
    </ul>
  );
}
