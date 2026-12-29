// ایشو #6: worker پردازش صف — با `npm run worker` جدا از پروسهٔ وب اجرا می‌شود
// تا ساعات شلوغ مطب باعث انسداد درخواست‌های HTTP نشود.
import 'dotenv/config';
import { validateConfig, demoModeWarnings } from '../lib/config.js';
import { claimNextJob, markJobDone, markJobFailed } from './queue.js';
import { structureVisit } from './structuring.js';
import { getGroundedInsights } from './rag/ragAgent.js';
import { pool } from '../db/pool.js';
import { writeAuditLog } from '../lib/audit.js';

const POLL_INTERVAL_MS = Number(process.env.QUEUE_POLL_INTERVAL_MS || 2000);

async function handleStructureVisit(job) {
  const { visitId, specialty, rawInput, previousVisitSummary, templateChecks } = job.payload;
  const draft = await structureVisit({ specialty, rawInput, previousVisitSummary, templateChecks });
  // ایشو #28: بعد از ساخت‌دهی موفق، دستیار RAG نکات مرتبط از پایگاه دانش داخلی را
  // پیوست می‌کند (بدون تشخیص/تجویز) تا در صفحهٔ بازبینی به پزشک نمایش داده شود.
  const ragInsights = await getGroundedInsights({ specialty, structuredNote: draft });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id FROM visits WHERE id = $1 AND status = 'draft' FOR UPDATE`,
      [visitId]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return;
    }
    await client.query(`UPDATE clinical_notes SET ai_draft = $2, rag_insights = $3 WHERE visit_id = $1`, [
      visitId,
      JSON.stringify(draft),
      JSON.stringify(ragInsights),
    ]);
    await writeAuditLog(
      {
        entityType: 'clinical_note',
        entityId: visitId,
        action: 'edited',
        actorId: null,
        metadata: { source: 'structuring_pipeline', jobId: job.id },
      },
      client
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function handleSendSmsReminder(job) {
  const { reminderId } = job.payload;
  const client = await pool.connect();
  let reminder;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT r.id, r.message, p.phone,
              r.follow_up_id, r.appointment_id,
              CASE WHEN r.appointment_id IS NOT NULL THEN a.status ELSE NULL END AS appointment_status,
              CASE WHEN r.appointment_id IS NOT NULL THEN a.clinician_id ELSE NULL END AS appointment_clinician_id,
              CASE WHEN r.appointment_id IS NOT NULL THEN c.reminder_lead_minutes ELSE NULL END AS reminder_lead_minutes,
              CASE WHEN r.appointment_id IS NOT NULL THEN r.scheduled_for ELSE NULL END AS scheduled_for
       FROM sms_reminders r
       LEFT JOIN follow_up_items f ON f.id = r.follow_up_id
       LEFT JOIN visits v ON v.id = f.visit_id
       LEFT JOIN appointments a ON a.id = r.appointment_id
       LEFT JOIN clinicians cl ON cl.id = a.clinician_id
       LEFT JOIN clinics c ON c.id = cl.clinic_id
       JOIN patients p ON p.id = COALESCE(v.patient_id, a.patient_id)
       WHERE r.id = $1 AND r.status = 'scheduled' AND p.consent_recorded_at IS NOT NULL
         AND (
           (r.follow_up_id IS NOT NULL AND v.status = 'approved' AND f.status = 'pending')
           OR
           (r.appointment_id IS NOT NULL AND a.status = 'booked'
              AND a.starts_at > now()
              AND r.scheduled_for <= a.starts_at - make_interval(mins => COALESCE(c.reminder_lead_minutes, 60)))
         )
       FOR UPDATE`,
      [reminderId]
    );
    reminder = rows[0];
    if (!reminder) {
      await client.query('COMMIT');
      return;
    }
    await client.query(`UPDATE sms_reminders SET status = 'sending' WHERE id = $1`, [reminder.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const { getSMSProvider } = await import('./smsAdapter.js');
  try {
    await getSMSProvider().send(reminder.phone, reminder.message);
  } catch (err) {
    // شکست ارسال را روی رکورد یادآوری ثبت می‌کنیم تا در «مرکز اعلان‌ها» دیده شود و
    // job شکست‌خورده دوباره برای پیامک تکراری تلاش نکند.
    await pool.query(
      `UPDATE sms_reminders SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
      [reminder.id, 'sending_failed']
    );
    await writeAuditLog({
      entityType: 'sms_reminder', entityId: reminder.id, action: 'edited', actorId: null,
      metadata: { status: 'failed', followUpId: reminder.follow_up_id || null, appointmentId: reminder.appointment_id || null },
    }).catch(() => {});
    throw err;
  }
  await pool.query(`UPDATE sms_reminders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [reminder.id]);
  await writeAuditLog({
    entityType: 'sms_reminder', entityId: reminder.id, action: 'sent_to_patient', actorId: null,
    metadata: reminder.appointment_id ? { appointmentId: reminder.appointment_id, source: 'appointment_reminder' } : undefined,
  });
}

const HANDLERS = {
  structure_visit: handleStructureVisit,
  send_sms_reminder: handleSendSmsReminder,
};

async function tick() {
  const job = await claimNextJob();
  if (!job) return false;
  try {
    const handler = HANDLERS[job.type];
    if (!handler) throw new Error(`نوع job ناشناخته: ${job.type}`);
    await handler(job);
    await markJobDone(job.id);
    console.log(JSON.stringify({ event: 'job_done', jobId: job.id, type: job.type }));
  } catch {
    console.error(JSON.stringify({ event: 'job_failed', jobId: job.id, type: job.type }));
    await markJobFailed(job.id);
  }
  return true;
}

export async function runWorker({ signal, pollInterval = POLL_INTERVAL_MS, processNext = tick } = {}) {
  while (!signal?.aborted) {
    let handled = false;
    try {
      handled = await processNext();
    } catch {
      console.error(JSON.stringify({ event: 'queue_unavailable' }));
    }
    if (!handled && !signal?.aborted) {
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, pollInterval);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }
}

if (process.env.NODE_ENV !== 'test') {
  validateConfig();
  for (const warning of demoModeWarnings()) {
    console.warn(JSON.stringify({ event: 'demo_mode_warning', warning }));
  }
  const controller = new AbortController();
  let deadline;
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    deadline = setTimeout(() => process.exit(1), 30000);
    deadline.unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  runWorker({ signal: controller.signal }).finally(async () => {
    await pool.end();
    clearTimeout(deadline);
  });
}
