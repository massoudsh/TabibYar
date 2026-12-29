// قابلیت‌های برآمده از بررسی رقبا (دکتر ساینا، دکتر دکتر، پذیرش۲۴، دکتر تو):
// ۱) ساعات کاری مطب و وضعیت «الان باز است»
// ۲) لینک امن تأیید/لغو نوبت برای بیمار با توکن هش‌شده
// ۳) خروجی تقویم .ics برای افزودن نوبت به تقویم بیمار
// ۴) متن پیامک یادآوری نوبت
import crypto from 'node:crypto';
import { normalizeDigits, toJalaliString } from '../lib/locale.js';
import { appointmentLabels, timeInTehran, todayInTehran } from './appointments.js';

const DAY_KEYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'];
export const dayLabels = {
  sat: 'شنبه', sun: 'یکشنبه', mon: 'دوشنبه', tue: 'سه‌شنبه',
  wed: 'چهارشنبه', thu: 'پنجشنبه', fri: 'جمعه',
};
// ستون getDay() جاوااسکریپت (۰=یکشنبه) به کلید روز هفته در ساعات کاری.
const JS_DAY_TO_KEY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/**
 * ساعات کاری را از JSONB یا رشتهٔ فرم اعتبارسنجی می‌کند.
 * شکل معتبر: { sat: [{ open: '09:00', close: '13:00' }, ...], ..., fri: [...] }.
 * برای هر روز می‌توان چند بازه (مثلاً صبح و عصر) ثبت کرد؛ روز تعطیل آرایهٔ خالی است.
 */
export function normalizeWorkingHours(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of DAY_KEYS) {
    const ranges = value[key] ?? [];
    if (!Array.isArray(ranges)) return null;
    result[key] = [];
    for (const range of ranges) {
      const open = normalizeDigits(range?.open);
      const close = normalizeDigits(range?.close);
      if (typeof open !== 'string' || typeof close !== 'string' || !HHMM.test(open) || !HHMM.test(close) || close <= open) return null;
      result[key].push({ open, close });
    }
  }
  return result;
}

/** ساعات کاری را به جملات فارسی خوانا برای نمایش در پروفایل مطب تبدیل می‌کند. */
export function formatWorkingHours(hours) {
  const normalized = normalizeWorkingHours(hours);
  if (!normalized) return [];
  return DAY_KEYS.map(key => {
    const ranges = normalized[key];
    const text = ranges.length
      ? ranges.map(r => `${toPersianTime(r.open)} تا ${toPersianTime(r.close)}`).join('، ')
      : 'تعطیل';
    return { key, label: dayLabels[key], text, closed: !ranges.length };
  });
}

function toPersianTime(value) {
  const [hour, minute] = value.split(':').map(Number);
  return new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })
    .format(new Date(Date.UTC(2000, 0, 1, hour, minute)));
}

/** وضعیت باز/بسته بودن مطب در لحظهٔ جاری به وقت تهران. */
export function clinicOpenState(hours, now = new Date()) {
  const normalized = normalizeWorkingHours(hours);
  if (!normalized) return null;
  const day = todayInTehran(now);
  const key = JS_DAY_TO_KEY[new Date(`${day}T00:00:00Z`).getUTCDay()];
  const current = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  const ranges = normalized[key] || [];
  const openNow = ranges.some(r => current >= r.open && current < r.close);
  return { openNow, today: ranges, dayKey: key };
}

// ---------------------- توکن امن تأیید/لغو نوبت ----------------------

/** توکن تصادفی با آنتروپی ۲۵۶ بیت برای لینک تأیید/لغو بیمار؛ فقط هش آن ذخیره می‌شود. */
export function createConfirmationToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashConfirmationToken(token) {
  if (typeof token !== 'string' || !token) return null;
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function validConfirmationToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

// ---------------------- خروجی تقویم .ics ----------------------

/** تاریخ UTC را به قالب ICS (YYYYMMDDTHHMMSSZ) تبدیل می‌کند. */
export function icsDate(date) {
  return new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** متن داخل ICS را از کاراکترهای شکست خط و کاما دور می‌کند. */
function icsEscape(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function icsFold(line) {
  // RFC 5545: خطوط بلندتر از ۷۵ اکتت باید شکسته شوند.
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = '';
  let length = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, 'utf8');
    if (length + size > 75) {
      parts.push(current);
      current = ' ';
      length = 1;
    }
    current += char;
    length += size;
  }
  if (current) parts.push(current);
  return parts.join('\r\n');
}

/** فایل تقویم استاندارد .ics برای افزودن نوبت به تقویم بیمار (بدون هیچ دادهٔ بالینی). */
export function buildAppointmentICS({ appointmentId, startsAt, endsAt, patientName, clinicianName, clinicName, clinicPhone, clinicAddress, timestamp = new Date() }) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TabibYar//Appointments//FA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${appointmentId}@tabibyar`,
    `DTSTAMP:${icsDate(timestamp)}`,
    `DTSTART:${icsDate(startsAt)}`,
    `DTEND:${icsDate(endsAt)}`,
    `SUMMARY:${icsEscape(`نوبت ${clinicianName}${clinicName ? ` - ${clinicName}` : ''}`)}`,
    `DESCRIPTION:${icsEscape(`نوبت بیمار: ${patientName}`)}`,
    `LOCATION:${icsEscape([clinicName, clinicAddress].filter(Boolean).join('، '))}`,
  ];
  if (clinicPhone) lines.push(`X-CLINIC-PHONE:${icsEscape(clinicPhone)}`);
  lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:یادآوری نوبت', 'TRIGGER:-PT60M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}

// ---------------------- متن پیامک یادآوری نوبت ----------------------

/** متن پیامک یادآوری نوبت را از داده‌های نوبت می‌سازد (حداکثر ۴۸۰ کاراکتر طبق CHECK جدول). */
export function buildAppointmentReminderSMS({ patientName, clinicianName, clinicName, startsAt, status = 'booked' }) {
  const clinic = (clinicName || 'طبیب‌یار').trim();
  const dateText = toJalaliString(startsAt, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Tehran' });
  const timeText = timeInTehran(startsAt);
  const statusText = appointmentLabels[status] || 'ثبت‌شده';
  const line = `${patientName} عزیز، نوبت شما در ${clinic} با ${clinicianName} برای ${dateText} ساعت ${timeText} (${statusText}) است.`;
  const footer = 'برای تأیید یا لغو، لینک پیامک‌شده را باز کنید.';
  const text = `${line}\n${footer}`;
  return text.length <= 480 ? text : `${text.slice(0, 479)}…`;
}

/** خطوط ICS را برای آزمون‌پذیری تجزیه می‌کند (فقط برای استفاده داخلی تست). */
export function parseICS(text) {
  return String(text).split(/\r\n/).filter(Boolean);
}
