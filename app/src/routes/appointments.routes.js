import { Router } from 'express';
import { pool } from '../db/pool.js';
import { writeAuditLog } from '../lib/audit.js';
import { renderErrorPage } from '../lib/httpError.js';
import { authenticate } from '../middleware/authenticate.js';
import { atTehran, appointmentLabels, appointmentWindow, durations, isUuid, shiftDay,
  suggestedSlots, timeInTehran, todayInTehran, validDay } from '../services/appointments.js';

export const appointmentsRouter = Router();
appointmentsRouter.use('/appointments', authenticate);

const agendaUrl = day => `/appointments?day=${day}`;
const revisionFrom = value => typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : null;
const messages = {
  saved: 'تغییر ثبت شد.', overlap: 'این بازه برای پزشک یا بیمار رزرو شده است. ساعت دیگری انتخاب کنید.',
  duplicate: 'این بیمار از قبل در صف انتظار شماست.',
  invalid: 'زمان آینده، مدت معتبر و پایان نوبت در همان روز را بررسی کنید.',
  stale: 'این مورد در دسترس نیست یا وضعیت آن دیگر اجازهٔ این تغییر را نمی‌دهد.',
};

appointmentsRouter.get('/appointments', async (req, res) => {
  const today = todayInTehran();
  const day = validDay(req.query.day) || today;
  const { sub, clinicId } = req.user;
  const [agenda, waiting, patients] = await Promise.all([
    pool.query(`SELECT a.id, a.patient_id, a.status, a.starts_at, a.ends_at, a.revision, p.full_name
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
