import { normalizeDigits } from '../lib/locale.js';

const DAY_MS = 86_400_000;
const tehranDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tehran', dateStyle: 'short' });
const tehranTime = new Intl.DateTimeFormat('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tehranHour = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tehran', hour: '2-digit', hourCycle: 'h23' });

export const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
export const todayInTehran = (now = new Date()) => tehranDate.format(now);
export const timeInTehran = date => tehranTime.format(new Date(date));
export const durations = [15, 30, 45, 60];
export const appointmentLabels = {
  booked: 'ثبت‌شده', attended: 'مراجعه کرد', cancelled: 'لغوشده', no_show: 'عدم مراجعه', waiting: 'در انتظار', removed: 'حذف از صف',
};

export function validDay(input) {
  if (typeof input !== 'string') return null;
  const day = normalizeDigits(input);
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(day) || day < '2023-01-01') return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === day ? day : null;
}

export const shiftDay = (day, offset) => new Date(+new Date(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
// Scheduling is limited to modern Iran standard time, after the abolition of DST.
export const atTehran = (day, time = '00:00') => new Date(`${day}T${time}:00+03:30`);

/** سلام متناسب با ساعت روز به وقت تهران (۵ تا ۱۲ صبح، ۱۲ تا ۱۷ روز، ۱۷ تا ۲۰ عصر). */
export function greetingInTehran(now = new Date()) {
  const hour = Number(tehranHour.format(now));
  if (hour >= 5 && hour < 12) return 'صبح بخیر';
  if (hour >= 12 && hour < 17) return 'روز بخیر';
  if (hour >= 17 && hour < 20) return 'عصر بخیر';
  return 'شب بخیر';
}

/**
 * مقدار ورودی datetime-local فرم‌ها را به وقت تهران تفسیر می‌کند (نه منطقه‌زمانی سرور).
 * قالب مورد انتظار: YYYY-MM-DDTHH:mm با رقم‌های لاتین یا فارسی؛ مقدار نامعتبر null است.
 */
export function tehranDateTimeFromInput(input) {
  if (typeof input !== 'string') return null;
  const value = normalizeDigits(input).trim();
  // ISO کامل با منطقه‌زمانی صریح (Z یا ±HH:MM) نیاز به تفسیر ندارد.
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? null : parsed;
  }
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value);
  if (!match || !validDay(match[1])) return null;
  return atTehran(match[1], `${match[2]}:${match[3]}`);
}

export function appointmentWindow({ day, time, duration }, now = new Date()) {
  day = validDay(day);
  time = typeof time === 'string' ? normalizeDigits(time) : '';
  duration = typeof duration === 'string' ? Number(normalizeDigits(duration)) : duration;
  if (!day || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !durations.includes(duration)) return null;
  const start = atTehran(day, time);
  const end = new Date(+start + duration * 60_000);
  if (start <= now || end > atTehran(shiftDay(day, 1))) return null;
  return { day, start, end };
}

export function suggestedSlots(day, entries, now = new Date()) {
  const occupied = entries.filter(row => row.status === 'booked' || row.status === 'attended');
  const result = [];
  for (let minute = 9 * 60; minute <= 16 * 60 + 30; minute += 30) {
    const time = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${minute % 60 === 0 ? '00' : '30'}`;
    const slot = appointmentWindow({ day, time, duration: 30 }, now);
    if (slot && !occupied.some(row => new Date(row.starts_at) < slot.end && new Date(row.ends_at) > slot.start)) {
      result.push({ time, label: timeInTehran(slot.start) });
    }
  }
  return result;
}
