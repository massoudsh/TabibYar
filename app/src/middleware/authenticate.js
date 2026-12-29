// ایشو #9 + #21: استخراج و اعتبارسنجی JWT از کوکی/هدر، مقداردهی req.user برای RBAC.
import { pool } from '../db/pool.js';
import { verifyToken } from '../lib/auth.js';
import { clinicOpenState } from '../services/patientEngagement.js';

export async function authenticate(req, res, next) {
  const token = req.cookies?.token || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) {
    if (req.accepts('html')) return res.redirect('/login');
    return res.status(401).json({ error: 'احراز هویت لازم است' });
  }
  try {
    req.user = verifyToken(token); // { sub, clinicId, role, specialty }
    res.locals.user = req.user;
    // پروفایل سبک مطب برای برندینگ مشترک در سربرگ و صفحات چاپی؛ خطای دیتابیس جلوی رندر را نمی‌گیرد.
    // فقط برای درخواست‌های HTML خوانده می‌شود تا APIهای JSON بدون کوئری اضافه بمانند.
    if (req.accepts('html')) try {
      const { rows } = await pool.query(
        'SELECT name, tagline, phone, address, accent_color, working_hours FROM clinics WHERE id = $1',
        [req.user.clinicId]
      );
      if (rows[0]) {
        const clinic = rows[0];
        clinic.openState = clinicOpenState(clinic.working_hours);
        res.locals.clinic = clinic;
      }
    } catch {
      res.locals.clinic = null;
    }
    next();
  } catch {
    if (req.accepts('html')) return res.redirect('/login');
    return res.status(401).json({ error: 'توکن نامعتبر یا منقضی‌شده' });
  }
}
