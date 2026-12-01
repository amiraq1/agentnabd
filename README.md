# نبض (agentnabd)

واجهة محادثة ووكيل أدوات يعملان على خادم Node: المحادثة تمر عبر مزوّد OpenAI-compatible،
والوكيل ينفّذ الأدوات على الخادم مع بوابة موافقة موقّعة، وتُطبَّق الترحيلات تلقائياً.

## المتطلبات

- Node.js `>=22 <25` (مثبّت في `engines` داخل `package.json`).
- لا حاجة إلى قاعدة بيانات محلياً: بدون `DATABASE_URL` يعمل التطبيق على PGLite مدمج.

## التشغيل المحلي

```bash
npm ci
cp .env.example .env        # ثم املأ ما تحتاجه فقط
npm run dev                 # http://localhost:8080
```

- **بلا مصادقة محلياً:** إمّا عيّن `NABD_ACCESS_TOKEN` وسجّل الدخول بالرمز، أو استخدم
  `NABD_DEV_ALLOW_NO_AUTH=true` مع فتح التطبيق على `http://127.0.0.1:8080` / `localhost`
  (هذا الخيار مرفوض تماماً في الإنتاج).
- **بدون `NABD_ACCESS_TOKEN` في الإنتاج:** يرد `/api/chat` و `/api/agent/approve` بـ
  `503 auth_not_configured` عمداً (fail-closed)، ويُسجَّل سبب واضح في سجل الخادم فقط.

## الفحوصات

```bash
npm run typecheck
npm run lint
npm test                              # scripts/**/*.test.mjs ثم اختبارات src عبر --experimental-strip-types
npm audit --omit=dev
npm run build                         # vite build ثم db:migrate
```

## النشر على Vercel

`vercel.json` يضبط `installCommand` على `npm ci --omit=dev` ويضيف ترويسات الأمان
(CSP, HSTS, Permissions-Policy, CORP). متغيّرات البيئة:

| المتغيّر | إلزامي؟ | الغرض |
| --- | --- | --- |
| `NABD_ACCESS_TOKEN` | **نعم** (أو فعّل `VITE_AUTH_ENABLED=true` مع مزوّد هوية) | حماية `/api/chat` و `/api/agent/approve` |
| `NABD_APPROVAL_SECRET` | **نعم عملياً** | توقيع موافقات الوكيل بـ HMAC لتُقبل على أي مثيل Serverless |
| `NABD_SESSION_SECRET` | لا | سرّ منفصل لتوقيع كوكي الجلسة |
| `DATABASE_URL` | لا | Postgres/Neon؛ بدونه PGLite داخل العملية (غير مناسب للنشر) |
| `UNOROUTER_API_KEY` / `UNOROUTER_BASE_URL` | لا | مزوّد المحادثة السحابي |
| `LOCAL_LLM_BASE_URL` / `LOCAL_LLM_MODEL` / `LOCAL_LLM_API_KEY` | لا | نموذج محلي معزول تماماً عن السحابة |
| `TAVILY_API_KEY` / `GITHUB_TOKEN` | لا | أدوات البحث وGitHub |
| `NABD_TRUST_PROXY` / `NABD_ALLOWED_ORIGINS` | لا | الثقة بترويسات البروكسي والأصول المسموحة |

## ملاحظات معمارية

- **الترحيلات:** كل ملفات `.sql` تحت `migrations/` تُقرأ **بشكل تكراري** بواسطة
  `scripts/migrate.mjs` (النشر) و`src/lib/db.ts` (PGLite)، وتُسجَّل في `_migrations`
  بمسارها النسبي (`auth/0001_auth.sql`) بترتيب حتمي. لا تنقل ملفات الترحيل يدوياً.
- **بوابة الموافقة:** كل موافقة تحمل توكن HMAC-SHA256 يحتوي المعرّفات والمعاملات
  المصدّقة وحالة الاستئناف ومهلة 5 دقائق، فيمكن لمثيل خادم آخر قبولها دون قاعدة بيانات،
  مع منع إعادة الاستخدام محلياً لكل مثيل.
- **الأمان:** لا تُكشف أسماء متغيّرات البيئة في ردود HTTP، والجلسة في كوكي
  `HttpOnly; SameSite=Strict; Secure`، والطلبات تتطلب نفس الأصل، وأداة `web` تثبّت
  عنوان IP المُتحقَّق منه لمنع DNS rebinding.
