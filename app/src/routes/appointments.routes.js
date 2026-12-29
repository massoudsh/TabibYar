import { Router } from 'express';
import { pool } from '../db/pool.js';
import { writeAuditLog } from '../lib/audit.js';
import { renderErrorPage } from '../lib/httpError.js';
import { authenticate } from '../middleware/authenticate.js';
import { loginRateLimit } from '../middleware/security.js';
import { enqueue } from '../services/queue.js';
import { atTehran, appointmentLabels, appointmentWindow, durations, isUuid, shiftDay,
  suggestedSlots, tehranDateTimeFromInput, timeInTehran, todayInTehran, validDay } from '../services/appointments.js';
import { buildAppointmentICS, buildAppointmentReminderSMS, createConfirmationToken, hashConfirmationToken,
  validConfirmationToken } from '../services/patientEngagement.js';

export const appointmentsRouter = Router();
appointmentsRouter.use('/appointments', authenticate);

const agendaUrl = day => `/appointments?day=${day}`;
const revisionFrom = value => typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : null;
const messages = {
  saved: 'تغییر ثبت شد.', overlap: 'این بازه برای پزشک یا بیمار رزرو شده است. ساعت دیگری انتخاب کنید.',
  duplicate: 'این بیمار از قبل در صف انتظار شماست.',
  invalid: 'زمان آینده، مدت معتبر و پایان نوبت در همان روز را بررسی کنید.',
  stale: 'این مورد در دسترس نیست یا وضعیت آن دیگر اجازهٔ این تغییر را نمی‌دهد.',
  reminder_scheduled: 'یادآوری پیامکی زمان‌بندی شد.',
  reminder_cancelled: 'یادآوری پیامکی لغو شد.',
  reminder_invalid: 'زمان یادآوری باید در آینده و پیش از شروع نوبت باشد.',
  reminder_duplicate: 'برای این نوبت از قبل یادآوری فعال ثبت شده است.',
  reminder_stale: 'یادآوری دیگر فعال نیست.',
  reminder_no_consent: 'رضایت بیمار برای ارسال پیامک ثبت نشده است.',
  link_created: 'لینک امن تأیید/لغو ساخته شد؛ فقط همین یک‌بار نمایش داده می‌شود.',
  link_invalid: 'نوبت باید ثبت‌شده و در آینده باشد.',
};

appointmentsRouter.get('/appointments', async (req, res) => {
  const today = todayInTehran();
  const day = validDay(req.query.day) || today;
  const { sub, clinicId } = req.user;
  const [agenda, waiting, patients] = await Promise.all([
    pool.query(`SELECT a.id, a.patient_id, a.status, a.starts_at, a.ends_at, a.revision, p.full_name, p.consent_recorded_at
      FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE a.clinician_id = $1 AND p.clinic_id = $2 AND a.starts_at >= $3 AND a.starts_at < $4
      ORDER BY a.starts_at, a.id`, [sub, clinicId, atTehran(day), atTehran(shiftDay(day, 1))]),
    pool.query(`SELECT a.id, a.patient_id, a.created_at, a.revision, p.full_name
      FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE a.clinician_id = $1 AND p.clinic_id = $2 AND a.status = 'waiting'
      ORDER BY a.created_at, a.id`, [sub, clinicId]),
    pool.query('SELECT id, full_name FROM patients WHERE clinic_id = $1 ORDER BY full_name, id', [clinicId]),
  ]);
  const bookingDay = day < today ? today : day;
  const slots = suggestedSlots(day, agenda.rows);
  res.render('appointments', {
    day, today, bookingDay, shiftDay, atTehran, timeInTehran, durations, appointmentLabels,
    entries: agenda.rows, waiting: waiting.rows, patients: patients.rows,
    now: new Date(),
    selectedPatient: isUuid(req.query.patient) ? req.query.patient : '',
    slots, selectedTime: slots.find(slot => slot.time === req.query.time)?.time || '',
    message: typeof req.query.result === 'string' && Object.hasOwn(messages, req.query.result) ? messages[req.query.result] : '',
    saved: req.query.result === 'saved',
  });
});

async function change(req, res, day, operation, status, action = 'edited') {
  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    const { rows } = await operation(client);
    if (rows.length) {
      await writeAuditLog({ entityType: 'appointment', entityId: rows[0].id,
        actorId: req.user.sub, action, metadata: { status } }, client);
    }
    await client.query('COMMIT');
    result = rows.length ? 'saved' : 'stale';
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23P01') result = 'overlap';
    else if (error.code === '23505' && error.constraint === 'appointments_one_waiting') result = 'duplicate';
    else throw error;
  } finally {
    client.release();
  }
  if (result === 'saved' || result === 'overlap') {
    console.info(JSON.stringify({ event: `appointment_${result}`, requestId: req.requestId, status }));
  }
  return res.redirect(303, `${agendaUrl(day)}&result=${result}`);
}

appointmentsRouter.post('/appointments', async (req, res) => {
  const { patient_id: patientId, intent } = req.body;
  if (!isUuid(patientId) || !['book', 'wait'].includes(intent)) return renderErrorPage(res, 400, 'بیمار یا اقدام نامعتبر است.');
  const day = validDay(req.body.day) || todayInTehran();
  const status = intent === 'wait' ? 'waiting' : 'booked';
  const window = status === 'booked' ? appointmentWindow(req.body) : null;
  if (status === 'booked' && !window) return res.redirect(303, `${agendaUrl(day)}&result=invalid`);
  return change(req, res, day, client => client.query(
    `INSERT INTO appointments (clinician_id, patient_id, status, starts_at, ends_at)
     SELECT $1, p.id, $4, $5, $6 FROM patients p WHERE p.id = $2 AND p.clinic_id = $3 RETURNING id`,
    [req.user.sub, patientId, req.user.clinicId, status, window?.start ?? null, window?.end ?? null]
  ), status, 'created');
});

appointmentsRouter.post('/appointments/:id/schedule', async (req, res) => {
  if (!isUuid(req.params.id)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const day = validDay(req.body.day) || todayInTehran();
  const window = appointmentWindow(req.body);
  if (!window) return res.redirect(303, `${agendaUrl(day)}&result=invalid`);
  const revision = revisionFrom(req.body.revision);
  if (revision === null) return renderErrorPage(res, 400, 'نسخهٔ نوبت نامعتبر است.');
  return change(req, res, day, client => client.query(
    `UPDATE appointments a SET status = 'booked', starts_at = $4, ends_at = $5, revision = a.revision + 1 FROM patients p
     WHERE a.id = $1 AND a.clinician_id = $2 AND p.id = a.patient_id AND p.clinic_id = $3
       AND a.status IN ('waiting', 'booked') AND a.revision = $6 RETURNING a.id`,
    [req.params.id, req.user.sub, req.user.clinicId, window.start, window.end, revision]
  ), 'booked');
});

const sourceStatus = new Map([['removed', 'waiting'], ['cancelled', 'booked'], ['attended', 'booked'], ['no_show', 'booked']]);
appointmentsRouter.post('/appointments/:id/status', async (req, res) => {
  if (!isUuid(req.params.id)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const day = validDay(req.body.day) || todayInTehran();
  const status = req.body.status;
  const revision = revisionFrom(req.body.revision);
  if (!sourceStatus.has(status) || revision === null) return renderErrorPage(res, 400, 'وضعیت یا نسخهٔ نوبت نامعتبر است.');
  return change(req, res, day, client => client.query(
    `UPDATE appointments a SET status = $4, revision = a.revision + 1 FROM patients p
     WHERE a.id = $1 AND a.clinician_id = $2 AND p.id = a.patient_id AND p.clinic_id = $3 AND a.status = $5 AND a.revision = $6
       AND CASE $4 WHEN 'no_show' THEN a.ends_at <= now() WHEN 'attended' THEN a.starts_at <= now() ELSE true END
     RETURNING a.id`, [req.params.id, req.user.sub, req.user.clinicId, status, sourceStatus.get(status), revision]
  ), status);
});

// ---------------------- نمای هفته و نسخهٔ چاپی ----------------------

appointmentsRouter.get('/appointments/week', async (req, res) => {
  const today = todayInTehran();
  const day = validDay(req.query.day) || today;
  // روز شروع هفته از شنبه (در تقویم میلادی تاریخ روز شنبه = day - offset).
  const weekdayInTehran = (new Date(`${day}T00:00:00Z`).getUTCDay() + 1) % 7; // شنبه=۰ ... جمعه=۶
  const weekStart = shiftDay(day, -weekdayInTehran);
  const weekDays = Array.from({ length: 7 }, (_, index) => shiftDay(weekStart, index));
  const { sub, clinicId } = req.user;
  const { rows } = await pool.query(
    `SELECT a.id, a.patient_id, a.status, a.starts_at, a.ends_at, p.full_name
     FROM appointments a JOIN patients p ON p.id = a.patient_id
     WHERE a.clinician_id = $1 AND p.clinic_id = $2 AND a.status IN ('booked', 'attended', 'no_show')
       AND a.starts_at >= $3 AND a.starts_at < $4
     ORDER BY a.starts_at, a.id`,
    [sub, clinicId, atTehran(weekStart), atTehran(shiftDay(weekStart, 7))]
  );
  const days = weekDays.map(date => ({
    date,
    isToday: date === today,
    entries: rows.filter(row => todayInTehran(new Date(row.starts_at)) === date),
  }));
  res.render('appointments-week', {
    weekStart, weekDays, days, today, prevWeek: shiftDay(weekStart, -7), nextWeek: shiftDay(weekStart, 7),
    atTehran, timeInTehran, appointmentLabels,
  });
});

appointmentsRouter.get('/appointments/print', async (req, res) => {
  const today = todayInTehran();
  const day = validDay(req.query.day) || today;
  const { sub, clinicId } = req.user;
  const [agenda, clinic, clinician] = await Promise.all([
    pool.query(
      `SELECT a.id, a.patient_id, a.status, a.starts_at, a.ends_at, p.full_name, p.phone
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE a.clinician_id = $1 AND p.clinic_id = $2 AND a.status IN ('booked', 'attended', 'no_show')
         AND a.starts_at >= $3 AND a.starts_at < $4
       ORDER BY a.starts_at, a.id`,
      [sub, clinicId, atTehran(day), atTehran(shiftDay(day, 1))]
    ),
    pool.query('SELECT id, name, phone, address, tagline FROM clinics WHERE id = $1', [clinicId]),
    pool.query('SELECT full_name FROM clinicians WHERE id = $1', [sub]),
  ]);
  res.render('appointments-print', {
    day, atTehran, timeInTehran, appointmentLabels,
    entries: agenda.rows, clinic: clinic.rows[0] || null,
    clinicianName: clinician.rows[0]?.full_name || '',
  });
});

// ---------------------- یادآوری پیامکی نوبت و مرکز اعلان‌ها ----------------------

appointmentsRouter.get('/appointments/reminders', async (req, res) => {
  const { sub, clinicId } = req.user;
  const [reminders, upcoming] = await Promise.all([
    pool.query(
      `SELECT r.id, r.status, r.scheduled_for, r.sent_at, r.message, r.failure_reason, r.cancelled_at,
              r.appointment_id, a.starts_at, p.full_name AS patient_name
       FROM sms_reminders r
       JOIN appointments a ON a.id = r.appointment_id
       JOIN patients p ON p.id = a.patient_id
       WHERE a.clinician_id = $1 AND p.clinic_id = $2
       ORDER BY r.scheduled_for DESC, r.id LIMIT 100`,
      [sub, clinicId]
    ),
    pool.query(
      `SELECT a.id, a.starts_at, a.status, a.revision, p.full_name, p.consent_recorded_at, p.phone,
              EXISTS (SELECT 1 FROM sms_reminders r WHERE r.appointment_id = a.id AND r.status IN ('scheduled', 'sending', 'sent')) AS has_reminder
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE a.clinician_id = $1 AND p.clinic_id = $2 AND a.status = 'booked' AND a.starts_at > now()
       ORDER BY a.starts_at, a.id LIMIT 50`,
      [sub, clinicId]
    ),
  ]);
  res.render('appointments-reminders', {
    reminders: reminders.rows, upcoming: upcoming.rows,
    atTehran, timeInTehran, appointmentLabels,
    message: typeof req.query.result === 'string' && Object.hasOwn(messages, req.query.result) ? messages[req.query.result] : '',
    saved: ['reminder_scheduled', 'reminder_cancelled'].includes(req.query.result),
    reminderStatusLabels: {
      scheduled: 'زمان‌بندی‌شده', sending: 'در حال ارسال', sent: 'ارسال‌شده', failed: 'ناموفق', cancelled: 'لغوشده',
    },
  });
});

appointmentsRouter.post('/appointments/:id/reminders', async (req, res) => {
  if (!isUuid(req.params.id)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const { sub, clinicId } = req.user;
  const client = await pool.connect();
  let result = 'reminder_scheduled';
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT a.id, a.status, a.starts_at, p.full_name AS patient_name, p.consent_recorded_at,
              cl.full_name AS clinician_name, c.name AS clinic_name, c.reminder_lead_minutes
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN clinicians cl ON cl.id = a.clinician_id
       JOIN clinics c ON c.id = cl.clinic_id
       WHERE a.id = $1 AND a.clinician_id = $2 AND p.clinic_id = $3 AND a.status = 'booked'
       FOR UPDATE`, [req.params.id, sub, clinicId]
    );
    const appointment = rows[0];
    if (!appointment) { result = 'reminder_stale'; }
    else if (!appointment.consent_recorded_at) { result = 'reminder_no_consent'; }
    else {
      const now = new Date();
      const startsAt = new Date(appointment.starts_at);
      const leadMs = (Number(appointment.reminder_lead_minutes) || 60) * 60_000;
      // زمان پیش‌فرض: lead دقیقه قبل از نوبت؛ اگر گذشته باشد نصف فاصله تا نوبت.
      const defaultAt = new Date(Math.max(now.getTime() + 60_000, startsAt.getTime() - leadMs));
      const scheduledFor = req.body.scheduled_for ? tehranDateTimeFromInput(req.body.scheduled_for) : defaultAt;
      if (!scheduledFor || scheduledFor <= now || scheduledFor > new Date(startsAt.getTime() - 60_000)) {
        result = 'reminder_invalid';
      } else {
        const existing = await client.query(
          `SELECT id FROM sms_reminders WHERE appointment_id = $1 AND status IN ('scheduled', 'sending', 'sent') LIMIT 1`,
          [appointment.id]
        );
        if (existing.rows.length) result = 'reminder_duplicate';
        else {
          const message = buildAppointmentReminderSMS({
            patientName: appointment.patient_name,
            clinicianName: appointment.clinician_name,
            clinicName: appointment.clinic_name,
            startsAt,
          });
          const inserted = await client.query(
            `INSERT INTO sms_reminders (appointment_id, scheduled_for, message, created_by)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [appointment.id, scheduledFor, message, sub]
          );
          await enqueue('send_sms_reminder', { reminderId: inserted.rows[0].id }, scheduledFor, client);
          await writeAuditLog({
            entityType: 'sms_reminder', entityId: inserted.rows[0].id, action: 'created', actorId: sub,
            metadata: { appointmentId: appointment.id, scheduledFor: scheduledFor.toISOString(), source: 'appointment_reminder' },
          }, client);
        }
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (result === 'reminder_scheduled') {
    console.info(JSON.stringify({ event: 'appointment_reminder_scheduled', requestId: req.requestId }));
  }
  return res.redirect(303, `/appointments/reminders?result=${result}`);
});

appointmentsRouter.post('/appointments/:id/reminders/:reminderId/cancel', async (req, res) => {
  const { sub, clinicId } = req.user;
  if (!isUuid(req.params.id) || !isUuid(req.params.reminderId)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const client = await pool.connect();
  let cancelled = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE sms_reminders r SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE r.id = $1 AND r.appointment_id = a.id AND a.id = $2 AND a.clinician_id = $3 AND p.clinic_id = $4
         AND r.status = 'scheduled' RETURNING r.id`,
      [req.params.reminderId, req.params.id, sub, clinicId]
    );
    if (rows.length) {
      cancelled = true;
      await writeAuditLog({
        entityType: 'sms_reminder', entityId: rows[0].id, action: 'edited', actorId: sub,
        metadata: { status: 'cancelled', appointmentId: req.params.id, source: 'appointment_reminder' },
      }, client);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return res.redirect(303, `/appointments/reminders?result=${cancelled ? 'reminder_cancelled' : 'reminder_stale'}`);
});

// ---------------------- لینک امن تأیید/لغو نوبت و خروجی تقویم ----------------------

appointmentsRouter.post('/appointments/:id/confirmation-link', async (req, res) => {
  if (!isUuid(req.params.id)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const { sub, clinicId } = req.user;
  const token = createConfirmationToken();
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
  const client = await pool.connect();
  let created = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE appointments a SET confirmation_token_hash = $4, confirmation_expires_at = $5, revision = a.revision + 1
       FROM patients p WHERE a.id = $1 AND a.clinician_id = $2 AND p.id = a.patient_id AND p.clinic_id = $3
         AND a.status = 'booked' AND a.starts_at > now() RETURNING a.id`,
      [req.params.id, sub, clinicId, hashConfirmationToken(token), expiresAt]
    );
    if (rows.length) {
      created = true;
      await writeAuditLog({
        entityType: 'appointment', entityId: rows[0].id, action: 'edited', actorId: sub,
        metadata: { event: 'confirmation_link_created', expiresAt: expiresAt.toISOString() },
      }, client);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (!created) return res.redirect(303, `/appointments?result=link_invalid`);
  const day = validDay(req.body.day) || todayInTehran();
  res.render('appointment-link', {
    appointmentId: req.params.id, day, token, expiresAt,
    linkPath: `/appointments/confirm/${token}`,
  });
});

appointmentsRouter.get('/appointments/:id/calendar.ics', async (req, res) => {
  if (!isUuid(req.params.id)) return renderErrorPage(res, 404, 'موردی پیدا نشد.');
  const { sub, clinicId } = req.user;
  const { rows } = await pool.query(
    `SELECT a.id, a.starts_at, a.ends_at, a.status, p.full_name AS patient_name, cl.full_name AS clinician_name,
            c.name AS clinic_name, c.phone AS clinic_phone, c.address AS clinic_address
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     JOIN clinicians cl ON cl.id = a.clinician_id
     JOIN clinics c ON c.id = cl.clinic_id
     WHERE a.id = $1 AND a.clinician_id = $2 AND p.clinic_id = $3`,
    [req.params.id, sub, clinicId]
  );
  const appointment = rows[0];
  if (!appointment || !appointment.starts_at) return renderErrorPage(res, 404, 'نوبتی با زمان مشخص پیدا نشد.');
  const ics = buildAppointmentICS({
    appointmentId: appointment.id, startsAt: appointment.starts_at, endsAt: appointment.ends_at,
    patientName: appointment.patient_name, clinicianName: appointment.clinician_name,
    clinicName: appointment.clinic_name, clinicPhone: appointment.clinic_phone, clinicAddress: appointment.clinic_address,
  });
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="appointment-${appointment.id}.ics"`);
  res.send(ics);
});

// ---------------------- مسیرهای عمومی بیمار با توکن هش‌شده ----------------------
// این مسیرها بدون ورود و با محدودیت نرخ در دسترس‌اند؛ توکن خام هرگز در دیتابیس ذخیره نمی‌شود.
const confirmRateLimit = loginRateLimit({ limit: 30, windowMs: 10 * 60 * 1000 });

export const appointmentConfirmRouter = Router();

appointmentConfirmRouter.get('/appointments/confirm/:token', confirmRateLimit, async (req, res) => {
  const token = req.params.token;
  if (!validConfirmationToken(token)) return renderErrorPage(res, 404, 'لینک تأیید نوبت معتبر نیست یا منقضی شده است.');
  const { rows } = await pool.query(
    `SELECT a.id, a.status, a.starts_at, a.ends_at, a.confirmation_expires_at, p.full_name AS patient_name,
            cl.full_name AS clinician_name, c.name AS clinic_name, c.phone AS clinic_phone
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     JOIN clinicians cl ON cl.id = a.clinician_id
     JOIN clinics c ON c.id = cl.clinic_id
     WHERE a.confirmation_token_hash = $1`,
    [hashConfirmationToken(token)]
  );
  const appointment = rows[0];
  if (!appointment || appointment.status !== 'booked' || new Date(appointment.starts_at) <= new Date()
    || !appointment.confirmation_expires_at || new Date(appointment.confirmation_expires_at) <= new Date()) {
    return renderErrorPage(res, 404, 'لینک تأیید نوبت معتبر نیست یا منقضی شده است.');
  }
  await writeAuditLog({
    entityType: 'appointment', entityId: appointment.id, action: 'viewed', actorId: null,
    metadata: { event: 'patient_link_viewed' },
  });
  res.render('appointment-confirm', {
    token, appointment, timeInTehran,
    done: req.query.done === 'confirmed' ? 'confirmed' : req.query.done === 'cancelled' ? 'cancelled' : '',
  });
});

appointmentConfirmRouter.post('/appointments/confirm/:token', confirmRateLimit, async (req, res) => {
  const token = req.params.token;
  if (!validConfirmationToken(token)) return renderErrorPage(res, 404, 'لینک تأیید نوبت معتبر نیست یا منقضی شده است.');
  const decision = req.body.decision;
  if (!['confirm', 'cancel'].includes(decision)) return renderErrorPage(res, 400, 'انتخاب نامعتبر است.');
  const client = await pool.connect();
  let outcome = 'unavailable';
  let shown = null;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT a.id, a.status, a.starts_at, a.ends_at, a.revision, a.confirmation_expires_at,
              p.full_name AS patient_name, cl.full_name AS clinician_name,
              c.name AS clinic_name, c.phone AS clinic_phone
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN clinicians cl ON cl.id = a.clinician_id
       JOIN clinics c ON c.id = cl.clinic_id
       WHERE a.confirmation_token_hash = $1 FOR UPDATE OF a`,
      [hashConfirmationToken(token)]
    );
    const appointment = rows[0];
    const now = new Date();
    if (appointment) shown = appointment;
    if (appointment && appointment.status === 'booked' && new Date(appointment.starts_at) > now
      && appointment.confirmation_expires_at && new Date(appointment.confirmation_expires_at) > now) {
      if (decision === 'cancel') {
        await client.query(
          `UPDATE appointments SET status = 'cancelled', revision = revision + 1,
             confirmation_token_hash = NULL, confirmation_expires_at = NULL WHERE id = $1`,
          [appointment.id]
        );
        outcome = 'cancelled';
      } else {
        // تأیید: نوبت booked می‌ماند، توکن مصرف و نسخه بالا می‌رود تا لینک تکراری بی‌اثر شود.
        await client.query(
          `UPDATE appointments SET revision = revision + 1, confirmation_token_hash = NULL, confirmation_expires_at = NULL
           WHERE id = $1`, [appointment.id]
        );
        outcome = 'confirmed';
      }
      await writeAuditLog({
        entityType: 'appointment', entityId: appointment.id, action: 'edited', actorId: null,
        metadata: { event: decision === 'cancel' ? 'patient_cancelled' : 'patient_confirmed', by: 'patient' },
      }, client);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (outcome === 'unavailable') return renderErrorPage(res, 404, 'لینک تأیید نوبت معتبر نیست یا منقضی شده است.');
  res.render('appointment-confirm', {
    token, appointment: { ...shown, status: outcome === 'cancelled' ? 'cancelled' : 'booked' },
    timeInTehran, done: outcome,
  });
});
