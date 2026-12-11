/* عامل الخدمة (Service Worker) — بيخلي الموقع يتثبت كأبليكيشن على الموبايل.
   سياسة التخزين: مفيش تخزين لكود الموقع ولا للصفحات، كل طلب بيروح للسيرفر،
   فأي نشر جديد بيوصل للمستخدم فورًا ومافيش صفحات قديمة عالقة. */
const VERSION = '3alm-sw-v1';

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // نمسح أي كاش قديم لو كان موجود من نسخة سابقة
    try { const keys = await caches.keys(); await Promise.all(keys.map(k => caches.delete(k))); } catch (e) {}
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;                       // POST/PUT بيعدي عادي للسيرفر
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // أي حاجة من موقع تاني (الخطوط) بتعدي زي ما هي
  if (url.pathname.startsWith('/api/')) return;           // بيانات الـAPI دايمًا طازة من السيرفر

  // التنقل بين الصفحات: نحاول الشبكة الأول؛ لو مفيش نت نعرض صفحة بسيطة بدل خطأ المتصفح
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try { return await fetch(req, { cache: 'no-store' }); }
      catch (e) {
        return new Response('<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>عالم الشباب</title></head><body style="margin:0;background:#080d0b;color:#edfff4;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px"><div><h1 style="color:#00e676;font-size:20px">مفيش اتصال بالإنترنت</h1><p>اتأكد من الشبكة وجرب تاني.</p></div></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }
  // أي ملف تاني (JS/CSS/صور): من الشبكة على طول، بدون كاش
  event.respondWith(fetch(req, { cache: 'no-store' }));
});
