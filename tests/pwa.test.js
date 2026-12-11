/* فحوصات تثبيت الموقع كأبليكيشن (PWA): المانيفست والأيقونات وعامل الخدمة وربطهم في البناء.
   مفيش خادم هنا — بنقرأ الملفات ونتأكد إن كل حاجة موجودة ومظبوطة. */
const fs = require('fs'), path = require('path');
const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n + (x !== undefined ? '  -> ' + x : '')); };

const html = R('frontend/index.html');
const mainJsx = R('frontend/src/main.jsx');
const sw = R('frontend/public/sw.js');
const server = R('server/server.js');
const manifestRaw = R('frontend/public/manifest.webmanifest');
let man = null; try { man = JSON.parse(manifestRaw); } catch (e) {}
const pngSize = f => { const b = fs.readFileSync(path.join(__dirname, '..', 'frontend/public', f)); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

ok('ملف المانيفست JSON صحيح', !!man);
ok('المانيفست فيه اسم كامل واسم مختصر', !!man && man.name.length > 3 && !!man.short_name);
ok('اللغة عربي والاتجاه RTL', !!man && man.lang === 'ar' && man.dir === 'rtl');
ok('display = standalone (يفتح full screen)', !!man && man.display === 'standalone');
ok('start_url و scope على الجذر', !!man && man.start_url === '/' && man.scope === '/');
ok('ألوان المانيفست مطابقة للتصميم', !!man && man.background_color === '#080d0b' && man.theme_color === '#080d0b');

const icons = (man && man.icons) || [];
const sizes = icons.map(i => i.sizes);
ok('فيه أيقونة 192 وفيه 512', sizes.includes('192x192') && sizes.includes('512x512'), JSON.stringify(sizes));
ok('فيه أيقونة maskable لأندرويد', icons.some(i => (i.purpose || '').includes('maskable')));
ok('كل أيقونة في المانيفست موجودة بالحجم الصح', icons.every(i => {
  try { const s = pngSize(i.src.replace(/^\//, '')); return s.w === +i.sizes.split('x')[0] && s.h === +i.sizes.split('x')[1]; } catch (e) { return false; }
}));
ok('أيقونة آيفون 180 موجودة', (() => { try { const s = pngSize('icons/apple-touch-icon-180.png'); return s.w === 180 && s.h === 180; } catch (e) { return false; } })());

ok('الصفحة مربوطة بالمانيفست', /<link[^>]+rel=["']manifest["'][^>]+href=["']\/manifest\.webmanifest["']/.test(html));
ok('الصفحة فيها theme-color', /<meta[^>]+name=["']theme-color["'][^>]+content=["']#080d0b["']/.test(html));
ok('الصفحة فيها apple-touch-icon', /<link[^>]+rel=["']apple-touch-icon["']/.test(html));
ok('الصفحة فيها apple-mobile-web-app-capable', /name=["']apple-mobile-web-app-capable["'][^>]+content=["']yes["']/.test(html));
ok('الصفحة فيها وصف للجوجل', /<meta[^>]+name=["']description["']/.test(html));

ok('عامل الخدمة بيسجل من main.jsx', /serviceWorker\.register\(\s*'\/sw\.js'/.test(mainJsx));
ok('التسجيل في نسخة البناء بس', /import\.meta\.env\.PROD/.test(mainJsx));
ok('عامل الخدمة فيه معالج fetch', /addEventListener\(\s*'fetch'/.test(sw));
ok('عامل الخدمة بيعمل skipWaiting و clients.claim', /skipWaiting\(\)/.test(sw) && /clients\.claim\(\)/.test(sw));
ok('مفيش تخزين لكود الموقع (مفيش cache.put ولا caches.open)', !/cache\.put|caches\.open|addAll/.test(sw));
ok('طلبات الـAPI بتعدي من غير تدخل', /startsWith\('\/api\/'\)/.test(sw));
ok('فيه صفحة بديلة لو مفيش نت', /مفيش اتصال بالإنترنت/.test(sw));

ok('السيرفر بيعرف نوع ملف المانيفست', /\.webmanifest['"]?\s*:\s*['"]application\/manifest\+json/.test(server));
ok('السيرفر بيخدم sw.js كجافاسكريبت', /\.js['"]?\s*:\s*['"]text\/javascript/.test(server));

/* كل مسارات الموقع لسه موجودة — التطبيق بيفتح على نفس الصفحات */
const routes = R('frontend/src/App.jsx');
ok('مسار الأدمن لسه موجود', /path="\/admin"/.test(routes));
ok('مسارات الحجز والملاعب موجودة', /path="\/booking"/.test(routes) && /path="\/stadiums"/.test(routes));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
