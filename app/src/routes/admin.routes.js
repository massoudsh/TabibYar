// ایشو #21: RBAC پایه — این route فقط برای نقش admin مجاز است (نمونهٔ عملی enforcement).
import { Router } from 'express';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/rbac.js';
import { hashPassword } from '../lib/auth.js';
import { writeAuditLog } from '../lib/audit.js';
import { normalizeDigits } from '../lib/locale.js';
import { normalizeWorkingHours } from '../services/patientEngagement.js';

export const adminRouter = Router();
adminRouter.use('/admin', authenticate, requireRole('admin'));

adminRouter.get('/admin/analytics', async (req, res) => {
  const { rows } = await pool.query(
    `WITH clinic_visits AS (
       SELECT v.id, v.created_at
       FROM visits v
       JOIN clinicians c ON c.id = v.clinician_id
       WHERE c.clinic_id = $1
     )
     SELECT
       (SELECT COUNT(*) FROM clinic_visits WHERE created_at >= now() - INTERVAL '30 days') AS visits_last_30_days,
       (SELECT COUNT(*) FROM clinical_notes cn JOIN clinic_visits v ON v.id = cn.visit_id
        WHERE cn.approved_at >= now() - INTERVAL '30 days') AS approved_notes_last_30_days,
       (SELECT COUNT(*) FROM clinical_notes cn JOIN clinic_visits v ON v.id = cn.visit_id
        WHERE cn.approved_at >= now() - INTERVAL '30 days'
          AND cn.ai_draft IS NOT DISTINCT FROM cn.approved_content) AS unchanged_approvals_last_30_days,
       (SELECT AVG(EXTRACT(EPOCH FROM (cn.approved_at - v.created_at)) / 60)
        FROM clinical_notes cn JOIN clinic_visits v ON v.id = cn.visit_id
        WHERE cn.approved_at >= now() - INTERVAL '30 days') AS average_approval_minutes,
       (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (cn.approved_at - v.created_at)) / 60)
        FROM clinical_notes cn JOIN clinic_visits v ON v.id = cn.visit_id
        WHERE cn.approved_at >= now() - INTERVAL '30 days') AS median_approval_minutes,
       (SELECT COUNT(*) FROM audit_logs al JOIN clinic_visits v ON v.id = al.entity_id
        WHERE al.entity_type = 'visit' AND al.action = 'sent_to_patient'
          AND al.created_at >= now() - INTERVAL '30 days') AS sms_sent_last_30_days,
       (SELECT COUNT(*) FROM follow_up_items f JOIN clinic_visits v ON v.id = f.visit_id) AS follow_ups_total,
       (SELECT COUNT(*) FROM follow_up_items f JOIN clinic_visits v ON v.id = f.visit_id
        WHERE f.status = 'done') AS follow_ups_completed`,
    [req.user.clinicId]
  );

  const metrics = Object.fromEntries(
    Object.entries(rows[0]).map(([key, value]) => [key, Number(value) || 0])
  );
  res.render('analytics', { metrics });
});

adminRouter.post('/admin/clinicians', async (req, res) => {
  const { full_name, specialty, phone, password, role } = req.body;
  if (!full_name || !specialty || !phone || !password) {
    return res.status(400).json({ error: 'full_name، specialty، phone و password الزامی‌اند' });
  }
  const passwordHash = await hashPassword(password);
  const { rows } = await pool.query(
    `INSERT INTO clinicians (clinic_id, full_name, specialty, phone, role, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [req.user.clinicId, full_name, specialty, phone, role || 'physician', passwordHash]
  );
  await writeAuditLog({
    entityType: 'clinician',
    entityId: rows[0].id,
    action: 'created',
    actorId: req.user.sub,
  });
  res.status(201).json({ id: rows[0].id });
});

// ---------------------- پروفایل و برندینگ مطب (الهام‌گرفته از صفحهٔ مطب رقبا) ----------------------

const ACCENT = /^#[0-9a-f]{6}$/i;
const HOURS_FIELD = /^hours_([a-z]{3})_(\d{2})_(open|close)$/;

/** ساعات کاری را از فیلدهای سادهٔ فرم (hours_sat_0_open و ...) بازسازی می‌کند. */
function workingHoursFromForm(body) {
  const days = { sat: [], sun: [], mon: [], tue: [], wed: [], thu: [], fri: [] };
  const buckets = {};
  for (const [name, raw] of Object.entries(body || {})) {
    const match = HOURS_FIELD.exec(name);
    if (!match || typeof raw !== 'string') continue;
    const [, day, index, part] = match;
    if (!days[day] || Number(index) > 9) continue;
    buckets[`${day}:${index}`] ||= { day, index: Number(index), open: '', close: '' };
    buckets[`${day}:${index}`][part] = raw.trim();
  }
  for (const bucket of Object.values(buckets)) {
    if (!bucket.open && !bucket.close) continue; // ردیف خالی نادیده گرفته می‌شود
    days[bucket.day].push({ open: bucket.open, close: bucket.close, index: bucket.index });
  }
  for (const day of Object.keys(days)) {
    days[day] = days[day].sort((a, b) => a.index - b.index).map(({ open, close }) => ({ open, close }));
  }
  return { sat: days.sat, sun: days.sun, mon: days.mon, tue: days.tue, wed: days.wed, thu: days.thu, fri: days.fri };
}

const clinicMessages = {
  saved: 'پروفایل مطب ذخیره شد.',
  invalid: 'اطلاعات مطب را بررسی کنید: رنگ باید #rrggbb، تلفن معتبر و ساعت پایان هر بازه بعد از شروع آن باشد.',
};

adminRouter.get('/admin/clinic', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, tagline, phone, address, accent_color, working_hours, reminder_lead_minutes
     FROM clinics WHERE id = $1`,
    [req.user.clinicId]
  );
  const clinic = rows[0] || { name: '', tagline: '', phone: '', address: '', accent_color: '#087f73', working_hours: null, reminder_lead_minutes: 60 };
  const result = req.query.result;
  res.render('admin-clinic', {
    clinic,
    workingHours: normalizeWorkingHours(clinic.working_hours),
    message: typeof result === 'string' && Object.hasOwn(clinicMessages, result) ? clinicMessages[result] : '',
    saved: result === 'saved',
  });
});

adminRouter.post('/admin/clinic', async (req, res) => {
  const text = value => typeof value === 'string' ? value.trim() : '';
  const name = text(req.body.name);
  const tagline = text(req.body.tagline);
  const phone = normalizeDigits(text(req.body.phone));
  const address = text(req.body.address);
  const accent = text(req.body.accent_color) || '#087f73';
  const leadRaw = normalizeDigits(text(req.body.reminder_lead_minutes) || '60');
  const lead = /^\d{1,5}$/.test(leadRaw) ? Number(leadRaw) : NaN;
  const hoursRaw = req.body.hours_mode === 'custom' ? workingHoursFromForm(req.body) : null;
  const workingHours = hoursRaw === null ? null : normalizeWorkingHours(workingHoursRaw);
  const phoneOk = !phone || /^[0-9+\-() ]{7,20}$/.test(phone);
  const valid = name.length >= 2 && name.length <= 120 && tagline.length <= 200 && address.length <= 300
    && phoneOk && ACCENT.test(accent) && Number.isInteger(lead) && lead >= 0 && lead <= 10080
    && (hoursRaw === null || workingHours !== null);
  if (!valid) return res.redirect(303, '/admin/clinic?result=invalid');

  const { rows } = await pool.query(
    `UPDATE clinics SET name = $2, tagline = $3, phone = $4, address = $5, accent_color = $6,
       working_hours = $7, reminder_lead_minutes = $8, updated_at = now()
     WHERE id = $1 RETURNING id`,
    [req.user.clinicId, name, tagline || null, phone || null, address || null, accent.toLowerCase(),
      workingHours ? JSON.stringify(workingHours) : null, lead]
  );
  if (rows.length) {
    await writeAuditLog({
      entityType: 'clinic', entityId: rows[0].id, action: 'edited', actorId: req.user.sub,
      metadata: { source: 'clinic_settings', fields: ['name', 'tagline', 'phone', 'address', 'accent_color', 'working_hours', 'reminder_lead_minutes'] },
    });
  }
  console.info(JSON.stringify({ event: 'clinic_profile_updated', requestId: req.requestId }));
  return res.redirect(303, '/admin/clinic?result=saved');
});
