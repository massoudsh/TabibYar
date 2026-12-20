# طبیب‌یار — MVP سرور

پیاده‌سازی فاز اول طبق `docs/roadmap.md` و `docs/issues.md`. Node.js + Express + PostgreSQL،
بدون بیلد/باندلر (EJS سمت سرور) تا اجرا و دیپلوی ساده بماند.

## اجرا

```bash
cp .env.example .env   # مقداردهی DATABASE_URL, JWT_SECRET, ENCRYPTION_KEY
npm install
npm run migrate        # اجرای db/migrations/*.sql روی DATABASE_URL
npm run seed           # ساخت کلینیک/ادمین اولیه — ADMIN_PHONE=... ADMIN_PASSWORD=... npm run seed
npm run seed:demo      # دادهٔ نمایشی: ۲۰ بیمار با ویزیت، دارو، پیگیری، پیامک و audit (فقط دمو)
npm start               # سرور وب روی PORT (پیش‌فرض 3000)
npm run worker          # در ترمینال جدا — worker صف پردازش ساخت‌دهی (ایشو #6)
```

## اجرا با Docker Compose

از داخل همین پوشه: `docker compose up --build -d`. فایل `docker-compose.yaml` همان stack ریشهٔ مخزن است و `DATABASE_URL`، `JWT_SECRET`، `ENCRYPTION_KEY` و `POSTGRES_PASSWORD` را از `.env` می‌خواند (نمونه در `.env.example` ریشه). چون هر دو فایل نام پروژهٔ یکسانی دارند، فقط یکی از دو مسیر را استفاده کنید تا دو stack جدا روی یک نام ساخته نشود. راهنمای کامل در README ریشه است.

## مدیریت نوبت‌ها و صف انتظار

- از «نوبت‌ها» در منو یا از پروندهٔ بیمار وارد شوید. برنامهٔ روزانه با تاریخ شمسی و ساعت تهران نمایش داده می‌شود؛ ورودی تاریخ میلادی است.
- مدت نوبت می‌تواند ۱۵، ۳۰، ۴۵ یا ۶۰ دقیقه باشد. پیشنهادهای ۳۰ دقیقه‌ای بین ۹ تا ۱۷ بر اساس برنامهٔ پزشک‌اند؛ هنگام ثبت، تداخل هم برای پزشک و هم برای بیمار بررسی می‌شود.
- هر پزشک صف انتظار خودش را مدیریت می‌کند. افزودن بیمار به صف به زمان نیاز ندارد و می‌توان همان مورد را بعداً به نوبت تبدیل کرد. داشبورد حداکثر پنج نوبت باقی‌ماندهٔ امروز را نشان می‌دهد.
- جابه‌جایی، لغو، حضور و عدم مراجعه از برنامهٔ روزانه ثبت می‌شوند. نوبت‌دهی عمومی و ارسال پیامک تأیید یا یادآوری نوبت در این قابلیت وجود ندارد.
- پیش از بالا آوردن نسخهٔ جدید، مهاجرت `007_appointments.sql` را با `npm run migrate` اجرا کنید. نقش مهاجرت باید بتواند افزونهٔ `btree_gist` را فعال کند، یا مدیر پایگاه داده باید آن را از قبل در همان پایگاه فعال کند. در روش Docker Compose، سرویس `migrate` این مرحله را انجام می‌دهد.

## دادهٔ نمایشی (دمو)

`npm run seed:demo` یک کلینیک دمو، کاربر `admin` و ۲۰ بیمار ساختگی با پروندهٔ کامل می‌سازد تا داشبورد،
فهرست بیماران، پرونده، پیگیری‌ها و شاخص‌های ادمین با دادهٔ واقع‌نما نمایش داده شوند:

- ۲۴ ویزیت در ۳۰ روز اخیر با وضعیت‌های `draft`/`reviewed`/`approved` (چند ویزیت امروز)، پیش‌نویس ساخت‌یافتهٔ معتبر،
  نسخهٔ تأییدشده (بخشی بدون ویرایش و بخشی ویرایش‌شده)، داروها، پیگیری‌های باز/انجام‌شده، هشدارها،
  یادآوری پیامکی زمان‌بندی‌شده، jobهای انجام‌شده و audit log کامل (`created`/`edited`/`approved`/`sent_to_patient`).
- چهار نوبت نمونه در امروز و فردا و دو بیمار در صف انتظار.
- ورود پیش‌فرض: `09120000000` / `Demo@TabibYar1405` (با `DEMO_PHONE` و `DEMO_PASSWORD` قابل تغییر).
- اجرای دوباره idempotent است: فقط بیماران با شمارهٔ `091210000xx` حذف و بازسازی می‌شوند؛ به دادهٔ واقعی دست نمی‌زند.
- همهٔ درج‌ها در یک تراکنش‌اند و لاگ ساخت‌یافتهٔ JSON (`seed_started`، `demo_rows_built`، `seed_completed`، `seed_failed`)
  با `runId` و شمارش هر جدول چاپ می‌شود — قابل جمع‌آوری در همان مسیر لاگ سرویس.
- در Docker: `docker compose run --rm web node src/db/seed-demo.js` (پس از `migrate`).

### حالت دمو (DEMO_MODE)

با `DEMO_MODE=true` سرور وب هنگام بالا آمدن خودش seed دمو را اجرا می‌کند (با قفل مشاوره‌ای، پس چند نمونهٔ هم‌زمان
داده را تکرار نمی‌کنند)، صفحهٔ ورود شماره/رمز دمو را نشان می‌دهد و همهٔ صفحه‌ها نوار «حالت دمو» دارند.
در Compose پیش‌فرض `DEMO_MODE` روشن است، پس `docker compose up -d --build` بدون هیچ متغیر اضافه‌ای بلافاصله
قابل ورود است (`DEMO_MODE=false` برای خاموش‌کردن). حالت دمو در `NODE_ENV=production` هم مجاز است (دموی عمومی)،
ولی startup هشدار `demo_mode_warning` را در لاگ وب و worker ثبت می‌کند. اگر حساب دمو از قبل وجود داشته باشد،
رمز آن با `DEMO_PASSWORD` فعلی همگام می‌شود (فقط اگر کلینیک همان کلینیک دمو باشد).

برای عیب‌یابی ورود: `docker compose logs web | grep demo_mode` — باید `demo_mode_seeded` با ۲۰ بیمار دیده شود.

## تست

```bash
npm test   # شامل تست قیود نوبت‌دهی روی PostgreSQL تعبیه‌شده (PGlite)، بدون سرور دیتابیس جداگانه
```

## وضعیت پایدارسازی رابط و امنیت

- راه‌اندازی وب به `DATABASE_URL`، مقدار حداقل ۳۲ بایتی `JWT_SECRET` و `ENCRYPTION_KEY` با ۳۲ بایت پس از decode نیاز دارد. مقدار متغیرها در خطا نمایش داده نمی‌شود.
- فرم‌ها و درخواست‌های POST باید توکن `_csrf` یا هدر `X-CSRF-Token` مطابق کوکی صفحه را ارسال کنند؛ برای کلاینت API ابتدا صفحهٔ ورود را دریافت و کوکی را حفظ کنید.
- CSP اسکریپت درون‌خطی را نمی‌پذیرد. قالب ویزیت از data attribute امن و اسکریپت محلی خوانده می‌شود.
- `/health/live` زنده‌بودن پردازش و `/health/ready` دسترسی به دیتابیس را بررسی می‌کند. readiness هنوز سن صف را بررسی نمی‌کند.
- تأیید در رابط نیازمند تأیید صریح و ذخیرهٔ موفق است؛ ارسال پیامک مستقل باقی می‌ماند. موارد مبهم هنگام ذخیره خودکار حذف نمی‌شوند.
- تست‌های HTTP از سرور موقت و دیتابیس جایگزین استفاده می‌کنند و پس از پایان اتصال را می‌بندند؛ این تست‌ها معادل آزمون دیتابیس واقعی یا مرورگر نیستند.
- داروها و پیگیری‌ها با ردیف‌های ساختاریافته و افزودن/حذف ویرایش می‌شوند؛ pipe، newline و رقم فارسی حفظ می‌شود. ذخیرهٔ نامعتبر مانع تأیید است.
- وضعیت پردازش از endpoint محدود به پزشک، بدون متن بالینی، به‌روز می‌شود؛ polling در تب پنهان متوقف می‌شود. retry دستی تنها برای job شکست‌خورده، پس از ۶۰ ثانیه و با audit مجاز است.
- worker برای ساخت‌دهی حداکثر سه تلاش با backoff دارد؛ پیامک خودکار retry نمی‌شود تا ارسال تکراری رخ ندهد. خاموشی graceful تا ۳۰ ثانیه به job فعال فرصت می‌دهد؛ بازیابی job رهاشده در processing هنوز نیازمند اپراتور است.
- تأیید، پیگیری‌های عملیاتی را در همان تراکنش می‌سازد؛ زمان مبهم به تاریخ قطعی تبدیل نمی‌شود. ثبت ویزیت و ثبت یادآوری با job مربوطه اتمیک است.
- ورود در هر پردازش به ۲۰ تلاش در ۱۵ دقیقه برای هر IP محدود است؛ چند replica نیازمند محدودسازی مشترک است. رخدادهای رد CSRF و ورود ناموفق فقط event و request ID را لاگ می‌کنند.
- Dockerfileهای وب/STT، Compose و CI شامل migration دوباره، تست و audit اضافه شده‌اند؛ بیلد Docker و اجرای CI هنوز تأیید نشده‌اند. راهنمای سرور در README ریشه است.
- آخرین اجرای محلی: ۴۸ تست موفق؛ audit بدون مورد high/critical، با شش مورد moderate باقی‌مانده. تست‌ها شامل رندر EJS، HTTP و transactionهای جایگزین هستند، نه مرورگر یا PostgreSQL واقعی.
- برنامهٔ ۱۶ ایشویی هنوز کامل نیست: ضبط/آپلود صدا، بازبینی split-pane و بازگردانی هر فیلد، صفحه‌بندی/undo، تکمیل styleguide و دسترس‌پذیری، تبدیل ورودی شمسی و پیشنهاد زمان، ارزیابی کیفیت مصنوعی، و تکمیل ابزارهای مشارکت/lint باقی مانده‌اند. بررسی بصری و بیلد/اجرای واقعی سرور نیز انجام نشده‌اند.

## نگاشت ایشوها به کد

| ایشو | پیاده‌سازی |
|---|---|
| #1 پایپ‌لاین ساخت‌دهی | `src/services/structuring.js` + `src/services/queueWorker.js` |
| #2 انتخاب STT | `src/services/sttAdapter.js` (contract + mock) + سرویس خودمیزبان [`stt-service/`](../stt-service/) (مدل [`Paulwalker4884/whisper-persian`](https://huggingface.co/Paulwalker4884/whisper-persian)) + `docs/research/stt-vendor-comparison.md` |
| #3 JSON Schema | `src/schemas/structuredNote.schema.json` |
| #4 پرامپت اختصاصی تخصص | `src/services/prompts.js` |
| #5 علامت‌گذاری موارد مبهم | `missing_or_ambiguous` در schema + نمایش برجسته در `views/visit-review.ejs` |
| #6 صف پردازش | `src/services/queue.js` + جدول `jobs` (migration 003) |
| #7 ورود خلاصهٔ ویزیت | `views/visit-new.ejs` + `POST /visits` |
| #8 بازبینی/ویرایش inline | `views/visit-review.ejs` + `public/js/review.js` |
| #9 احراز هویت پزشک | `src/lib/auth.js` + `src/routes/auth.routes.js` |
| #10 تاریخچهٔ ویزیت | `GET /patients/:id` در `patients.routes.js` |
| #11 خلاصهٔ تغییرات از ویزیت قبل | `src/services/followup.js` در صفحهٔ review |
| #12/#13 مدل داده/DDL | `src/db/migrations/001_init.sql` (از `docs/db/schema.sql`) |
| #14 رمزنگاری در حالت ذخیره | `src/lib/crypto.js` (AES-256-GCM روی `national_id_encrypted`) |
| #15 Audit Log | `src/lib/audit.js` — فراخوانی‌شده در همهٔ mutationهای حساس |
| #16/#18 ارسال پیامک خلاصه | `POST /visits/:id/send-sms` + `smsAdapter.buildPatientSummarySMS` |
| #17 انتخاب سرویس پیامک | تصمیم نهایی: **Kavenegar** — `src/services/smsAdapter.js` (kavenegar/ippanel/mock) + `docs/research/sms-vendor-comparison.md`؛ فقط ثبت‌نام حساب/خط فرستنده با تیم عملیات باقی مانده |
| #19 بررسی حقوقی محل نگهداری داده | `docs/research/legal-data-residency.md` |
| #20 رضایت صریح بیمار | `src/lib/disclaimers.js` (CONSENT_TEXT) + `views/patient-new.ejs` + ستون `consent_version` |
| #21 RBAC پایه | `src/middleware/rbac.js` + `src/routes/admin.routes.js` (نمونهٔ enforcement) |
| #22 Disclaimer الزامی | `src/lib/disclaimers.js` + `views/partials/disclaimer.ejs` |
| #23/#24 مقایسه/شکایت تکرارشونده | `src/services/followup.js` |
| #25 پایلوت | `src/db/seed.js` + `docs/research/pilot-recruitment-plan.md` |
| #26 معیارهای موفقیت | `docs/research/success-metrics.md` |
| #27 جمع‌آوری فیدبک | `docs/research/feedback-collection-plan.md` |
| #28 دستیار RAG | `src/services/rag/` (knowledgeStore + retriever + ragAgent) + `src/knowledge/*.md` + `POST /visits/:id/ask` |
| #29 بازآرایی پوشهٔ app/ | همین جدول + ساختار زیرپوشه‌ای `src/services/rag/` و `src/knowledge/` |
| #30 بهبود UI/UX | `views/partials/header.ejs` + `public/css/style.css` + `views/patients-list.ejs` |

## دستیار RAG (ایشو #28)

بعد از هر ساخت‌دهی موفق (`services/queueWorker.js`)، دستیار RAG پایگاه دانش داخلی
(`src/knowledge/*.md`) را با بازیابی کلیدواژه‌محور (`services/rag/retriever.js`) جست‌وجو
می‌کند و نکات یادآوری/مستندسازی مرتبط را در `clinical_notes.rag_insights` ذخیره می‌کند —
این نکات در صفحهٔ بازبینی ویزیت نمایش داده می‌شوند. علاوه‌بر آن، پزشک می‌تواند از طریق
`POST /visits/:id/ask` سؤال آزاد بپرسد؛ پاسخ همیشه مبتنی بر منبع است، هرگز تشخیص یا تجویز
نمی‌دهد (`REFUSAL_KEYWORDS` در `ragAgent.js`) و در Audit Log با `action='rag_query'` ثبت
می‌شود. برای افزودن سند جدید به پایگاه دانش، `src/knowledge/README.md` را ببینید.

## محدودیت‌های شناخته‌شده (نیازمند تصمیم/اقدام انسانی، نه کد)

- STT، LLM و SMS در حالت `mock` تنظیم شده‌اند چون به اعتبار/قرارداد سرویس واقعی نیاز دارند؛
  adapterها آماده‌اند و فقط با env vars سوییچ می‌شوند.
- بررسی حقوقی نهایی محل نگهداری داده (#19) نیازمند مشاور حقوقی واقعی است.
- انتخاب پزشکان پایلوت (#25) و جمع‌آوری فیدبک واقعی (#27) اقدام میدانی تیم محصول است.
