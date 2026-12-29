-- بهبود تجربهٔ بیمار و مدیریت مطب (الهام‌گرفته از بررسی رقبای ایرانی):
-- ۱) پروفایل، برندینگ، تماس و ساعات کاری قابل‌تنظیم برای کلینیک
-- ۲) یادآوری پیامکی معنادار برای پیگیری‌ها *و* نوبت‌ها با وضعیت تحویل کامل
-- ۳) توکن هش‌شده برای لینک تأیید/لغو نوبت بیمار

ALTER TABLE clinics
    ADD COLUMN IF NOT EXISTS tagline TEXT,
    ADD COLUMN IF NOT EXISTS phone TEXT,
    ADD COLUMN IF NOT EXISTS address TEXT,
    ADD COLUMN IF NOT EXISTS accent_color TEXT DEFAULT '#087f73',
    ADD COLUMN IF NOT EXISTS working_hours JSONB,
    ADD COLUMN IF NOT EXISTS reminder_lead_minutes INTEGER NOT NULL DEFAULT 60,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_reminder_lead_minutes_check;
ALTER TABLE clinics ADD CONSTRAINT clinics_reminder_lead_minutes_check
    CHECK (reminder_lead_minutes BETWEEN 0 AND 10080);

-- یادآوری‌ها می‌توانند منبع «پیگیری» یا «نوبت» داشته باشند؛ ولی نه هر دو یا هیچ‌کدام.
ALTER TABLE sms_reminders ALTER COLUMN follow_up_id DROP NOT NULL;
ALTER TABLE sms_reminders
    ADD COLUMN IF NOT EXISTS appointment_id UUID REFERENCES appointments(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE sms_reminders DROP CONSTRAINT IF EXISTS sms_reminders_status_check;
ALTER TABLE sms_reminders ADD CONSTRAINT sms_reminders_status_check
    CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'cancelled'));

ALTER TABLE sms_reminders DROP CONSTRAINT IF EXISTS sms_reminders_source_check;
ALTER TABLE sms_reminders ADD CONSTRAINT sms_reminders_source_check
    CHECK ((follow_up_id IS NOT NULL) <> (appointment_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS idx_sms_reminders_appointment
    ON sms_reminders (appointment_id) WHERE appointment_id IS NOT NULL;

-- فقط هش توکن ذخیره می‌شود؛ خود توکن فقط در لینک ارسالی/نمایش داده‌شده وجود دارد.
ALTER TABLE appointments
    ADD COLUMN IF NOT EXISTS confirmation_token_hash TEXT,
    ADD COLUMN IF NOT EXISTS confirmation_expires_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS appointments_confirmation_token
    ON appointments (confirmation_token_hash) WHERE confirmation_token_hash IS NOT NULL;

-- «بدن» محدودیت audit در پلتفرم فعلی حفظ می‌شود؛ اقدام‌های یادآوری/تأیید نوبت
-- به‌صورت edited/sent_to_patient/viewed ثبت می‌شوند و metadata نوع رخداد را روشن می‌کند.
