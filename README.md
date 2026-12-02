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
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | لا | اتصال مباشر بـ OpenRouter لوضع الوكيل والمحادثة (الافتراضي الداعم للأدوات: `openai/gpt-4o-mini`؛ راجع `OPENROUTER_SUPPORTS_TOOLS`) |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | لا | اتصال مباشر بـ OpenAI لوضع الوكيل والمحادثة (الافتراضي الداعم للأدوات: `gpt-4o-mini`؛ راجع `OPENAI_SUPPORTS_TOOLS`) |
| `UNOROUTER_API_KEY` / `UNOROUTER_BASE_URL` | لا | مزوّد المحادثة فقط (`دردشة فقط` — يُرفض في وضع الوكيل لفقدان تمرير الأدوات) |
| `LOCAL_LLM_BASE_URL` / `LOCAL_LLM_MODEL` / `LOCAL_LLM_API_KEY` | لا | نموذج محلي معزول تماماً عن السحابة (`LOCAL_LLM_SUPPORTS_TOOLS=true\|false` لضبط الأدوات حسب الخادم) |
| `TAVILY_API_KEY` / `GITHUB_TOKEN` | لا | أدوات البحث وGitHub (`GITHUB_TOKEN` إلزامي للكتابة بصلاحية Contents/PR فقط) |
| `NABD_GITHUB_WRITE_ALLOWLIST` | لا | قائمة `owner/repo[,owner/repo]` المسموح بالكتابة إليها (أي صيغة خاطئة ترفض كل الكتابات) |
| `NABD_TRUST_PROXY` / `NABD_ALLOWED_ORIGINS` | لا | الثقة بترويسات البروكسي والأصول المسموحة |

## نماذج الوكيل ومزوّدو الأدوات

- **الاتصال المباشر الموصى به في وضع الوكيل:** اختر `OpenRouter المباشر` (`OPENROUTER_API_KEY`، الافتراضي `openai/gpt-4o-mini`) أو `OpenAI المباشر` (`OPENAI_API_KEY`، الافتراضي `gpt-4o-mini`) حتى تصل تعريفات `tools` وتستجيب استدعاءات `tool_calls` مباشرة دون تغليف وسيط.
- **مسار UnoRouter للمحادثة فقط:** نماذج UnoRouter (`auto`, `anthropic`, `google`, `openai`, `openrouter`) موسومة `دردشة فقط` وتُرفض صراحة (`HTTP 400`) في وضع الوكيل (fail-closed) بدل إرسال طلب بلا أدوات.
- **النموذج المحلي والتخصيص:** عند تعيين `LOCAL_LLM_BASE_URL` أو تغيير `OPENROUTER_MODEL` / `OPENAI_MODEL` إلى نموذج مخصّص، يتوقف دعم الأدوات على النموذج والخادم الفعليين؛ يمكن ضبط `*_SUPPORTS_TOOLS=true|false` لتأكيد القدرة أو تعطيل وضع الوكيل صراحة.

## أداة GitHub والكتابة الآمنة

تدعم أداة `github` القراءة (`repo_info`، `list_issues`، `read_file`) والكتابة عبر REST API فقط دون `git` محلي وفق التدفق الآمن:

1. **إنشاء فرع ميزة (`create_branch`)** ثم **إنشاء/تحديث ملف (`upsert_file`)** على ذلك الفرع ثم **فتح طلب سحب (`create_pull_request`)** (الافتراضي `draft: true`).
2. **الموافقة إلزامية دائماً:** كل عمليات الكتابة تمر عبر بوابة الموافقة الموقّعة (`ask`) حتى عند ضبط سياسة الأداة على `auto` (وتُرفض فوراً إذا كانت السياسة `off`).
3. **الفروع والمسارات المحمية:** يُمنع استهداف `main`/`master` أو `default_branch` الفعلي أو مسارات `.github/workflows/**` أو تضمين أسرار/توكنات.
4. **الحدود:** محتوى الملف ≤ `256 KiB` UTF-8، رسالة الاعتماد `1–500` حرفاً، عنوان PR ≤ `256` حرفاً، وصف PR ≤ `16 KiB`.
5. **قائمة السماح (`NABD_GITHUB_WRITE_ALLOWLIST`):** عند تركها فارغة تعتمد الحماية على نطاق التوكن وبوابة الموافقة؛ وعند ضبطها يجب أن تكون `owner/repo[,owner/repo]` بدقة دون wildcards.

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
