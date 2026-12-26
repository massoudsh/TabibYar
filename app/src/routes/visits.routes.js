// اپیک ۲ — رابط وب برای ورود خلاصهٔ ویزیت (#7)، بازبینی پیش‌نویس (#8)،
// خلاصهٔ تغییرات از ویزیت قبلی (#11)، ارسال پیامک پس از تأیید (#16).
import { isDeepStrictEqual } from 'node:util';
import { Router, raw } from 'express';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { writeAuditLog } from '../lib/audit.js';
import { enqueue } from '../services/queue.js';
import { validateStructuredNote } from '../services/structuring.js';
import { getPreviousApprovedVisit, diffVisits } from '../services/followup.js';
import { getSMSProvider, buildPatientSummarySMS } from '../services/smsAdapter.js';
import { answerQuestion } from '../services/rag/ragAgent.js';
import { getVisitTemplates } from '../services/prompts.js';
import { AI_DRAFT_DISCLAIMER, DIFFERENTIAL_DIAGNOSIS_DISCLAIMER } from '../lib/disclaimers.js';
import { approvedExportSections, buildReviewWorkspace } from '../services/reviewWorkspace.js';
import { standardOutputTemplates, templateChecks, validTemplateChecks } from '../services/outputTemplates.js';
import { ambientEnabled, getSTTProvider, validateAmbientWav } from '../services/sttAdapter.js';
import { suggestCodes } from '../services/coding.js';
import { tehranDateTimeFromInput } from '../services/appointments.js';
import { renderErrorPage } from '../lib/httpError.js';

function changedKeyFacts(before, after) {
  return ['findings', 'medications', 'warnings', 'follow_up'].filter(key =>
    !isDeepStrictEqual(before[key], after[key]));
}

export const visitsRouter = Router();
visitsRouter.use(['/visits', '/follow-ups', '/visit-output-templates'], authenticate);

visitsRouter.get('/follow-ups', async (req, res) => {
  const { rows: followUps } = await pool.query(
    `SELECT f.id, f.description, f.due_date, f.status, p.id AS patient_id, p.full_name AS patient_name
     FROM follow_up_items f
     JOIN visits v ON v.id = f.visit_id
     JOIN patients p ON p.id = v.patient_id
     WHERE v.clinician_id = $1
     ORDER BY CASE f.status WHEN 'pending' THEN 0 ELSE 1 END, f.due_date NULLS LAST`,
    [req.user.sub]
  );
  res.render('follow-ups', { followUps });
});

visitsRouter.post('/follow-ups/:id/reminders', async (req, res) => {
  const { message, scheduled_for } = req.body;
  // ورودی datetime-local بدون منطقه‌زمانی است؛ آن را به وقت تهران (نه ساعت سرور) تفسیر می‌کنیم.
  const scheduledFor = tehranDateTimeFromInput(scheduled_for);
  if (typeof message !== 'string' || !message.trim() || message.trim().length > 480 || !scheduledFor || scheduledFor <= new Date()) {
    return renderErrorPage(res, 400, 'متن یادآوری و زمان آیندهٔ معتبر (به وقت تهران) الزامی‌اند.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: followUps } = await client.query(
      `SELECT f.id FROM follow_up_items f
       JOIN visits v ON v.id = f.visit_id
       JOIN patients p ON p.id = v.patient_id
       WHERE f.id = $1 AND v.clinician_id = $2 AND v.status = 'approved'
         AND f.status = 'pending' AND p.consent_recorded_at IS NOT NULL FOR UPDATE`,
      [req.params.id, req.user.sub]
    );
    if (!followUps.length) {
      await client.query('ROLLBACK');
      return renderErrorPage(res, 404, 'پیگیریِ باز و تأییدشدهٔ دارای رضایت یافت نشد.');
    }
    const { rows } = await client.query(
      `INSERT INTO sms_reminders (follow_up_id, scheduled_for, message, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [req.params.id, scheduledFor, message.trim(), req.user.sub]
    );
    await enqueue('send_sms_reminder', { reminderId: rows[0].id }, scheduledFor, client);
    await writeAuditLog({
      entityType: 'sms_reminder', entityId: rows[0].id, action: 'created', actorId: req.user.sub,
      metadata: { followUpId: req.params.id, scheduledFor: scheduledFor.toISOString() },
    }, client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.redirect('/follow-ups');
});

visitsRouter.post('/follow-ups/:id/complete', async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE follow_up_items f SET status = 'done'
     FROM visits v
     WHERE f.id = $1 AND f.visit_id = v.id AND v.clinician_id = $2 AND f.status = 'pending'
     RETURNING f.id, f.visit_id`,
    [req.params.id, req.user.sub]
  );
  if (!rows.length) return renderErrorPage(res, 404, 'پیگیریِ باز یافت نشد.');

  await writeAuditLog({
    entityType: 'follow_up_item',
    entityId: rows[0].id,
    action: 'edited',
    actorId: req.user.sub,
    metadata: { status: 'done', visitId: rows[0].visit_id },
  });
  res.redirect('/follow-ups');
});

// فهرست ویزیت‌ها: صف بازبینی پیش‌نویس‌ها (draft/reviewed) و یادداشت‌های تأییدشده.
visitsRouter.get('/visits', async (req, res) => {
  const filter = ['pending', 'approved', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const [visitsResult, countsResult] = await Promise.all([
    pool.query(
      `SELECT v.id, v.status, v.visit_date, p.id AS patient_id, p.full_name AS patient_name,
              cn.ai_draft IS NOT NULL AS has_draft
       FROM visits v
       JOIN patients p ON p.id = v.patient_id
       LEFT JOIN clinical_notes cn ON cn.visit_id = v.id
       WHERE v.clinician_id = $1
         AND CASE $2 WHEN 'pending' THEN v.status IN ('draft', 'reviewed')
                     WHEN 'approved' THEN v.status = 'approved'
                     ELSE true END
       ORDER BY v.visit_date DESC, v.created_at DESC
       LIMIT 100`,
      [req.user.sub, filter]
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ('draft', 'reviewed')) AS pending,
              COUNT(*) FILTER (WHERE status = 'approved') AS approved,
              COUNT(*) AS total
       FROM visits WHERE clinician_id = $1`,
      [req.user.sub]
    ),
  ]);
  const countRow = countsResult.rows[0] || {};
  res.render('visits-list', {
    visits: visitsResult.rows,
    filter,
    counts: {
      pending: Number(countRow.pending) || 0,
      approved: Number(countRow.approved) || 0,
      total: Number(countRow.total) || 0,
    },
  });
});

// ایشو #7: فرم ورود خلاصهٔ ویزیت (متن آزاد در فاز اول؛ صدا از طریق سرویس STT جدا آپلود می‌شود).
visitsRouter.get('/visits/new', async (req, res) => {
  const { rows: patients } = await pool.query(
    'SELECT id, full_name FROM patients WHERE clinic_id = $1 ORDER BY full_name',
    [req.user.clinicId]
  );
  const { rows: savedTemplates } = await pool.query(
    'SELECT id, label, checks FROM visit_output_templates WHERE clinician_id = $1 ORDER BY label', [req.user.sub]
  );
  res.render('visit-new', {
    outputTemplates: [...standardOutputTemplates, ...savedTemplates],
    savedTemplates, templateChecks, ambientAvailable: ambientEnabled(),
    patients,
    selectedPatient: patients.find(patient => patient.id === req.query.patient)?.id,
    specialty: req.user.specialty,
    templates: getVisitTemplates(req.user.specialty),
  });
});

visitsRouter.post('/visit-output-templates', async (req, res) => {
  const label = typeof req.body.label === 'string' ? req.body.label.trim() : '';
  const checks = validTemplateChecks(req.body.checks);
  if (!label || label.length > 80 || !checks.length) return renderErrorPage(res, 400, 'نام و موارد قالب را بررسی کنید.');
  await pool.query(`INSERT INTO visit_output_templates (clinician_id, label, checks) VALUES ($1, $2, $3)
    ON CONFLICT (clinician_id, label) DO UPDATE SET checks = EXCLUDED.checks`, [req.user.sub, label, checks]);
  res.redirect('/visits/new');
});

visitsRouter.post('/visits/ambient/:patientId', (req, res, next) => {
  if (!ambientEnabled()) return res.status(404).json({ error: 'ضبط محیطی فعال نیست.' });
  if (req.get('X-Recording-Consent') !== 'yes') return res.status(400).json({ error: 'رضایت جلسه الزامی است.' });
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(req.params.patientId)) {
    return res.status(404).json({ error: 'بیمار یافت نشد.' });
  }
  next();
}, raw({ type: 'audio/wav', limit: '10mb', inflate: false }), async (req, res) => {
  if (!validateAmbientWav(req.body)) {
    return res.status(400).json({ error: 'رضایت جلسه و صدای WAV معتبر الزامی است.' });
  }
  const { rows } = await pool.query(
    'SELECT id, consent_recorded_at FROM patients WHERE id = $1 AND clinic_id = $2',
    [req.params.patientId, req.user.clinicId]
  );
  if (!rows.length) return res.status(404).json({ error: 'بیمار یافت نشد.' });
  if (!rows[0].consent_recorded_at) return res.status(409).json({ error: 'ابتدا رضایت بیمار را در پرونده ثبت کنید.' });
  await writeAuditLog({ entityType: 'patient', entityId: rows[0].id, actorId: req.user.sub, action: 'viewed',
    metadata: { source: 'ambient_transcription_requested', encounterConsent: true } });
  try {
    res.json(await getSTTProvider().transcribeEncounter(req.body));
  } catch {
    console.warn(JSON.stringify({ event: 'ambient_transcription_failed', requestId: req.requestId }));
    res.status(502).json({ error: 'رونویسی انجام نشد. دوباره تلاش کنید یا یادداشت را دستی وارد کنید.' });
  }
});

// ایشو #1/#6: ثبت ویزیت + قرار دادن درخواست ساخت‌دهی در صف پردازش ناهمزمان.
visitsRouter.post('/visits', async (req, res) => {
  const { patient_id, raw_input } = req.body;
  if (typeof patient_id !== 'string' || typeof raw_input !== 'string' || !raw_input.trim() || raw_input.length > 26_000) {
    return res.status(400).json({ error: 'patient_id و raw_input الزامی‌اند' });
  }

  const { rows: patientRows } = await pool.query(
    'SELECT id FROM patients WHERE id = $1 AND clinic_id = $2',
    [patient_id, req.user.clinicId]
  );
  if (!patientRows.length) return res.status(404).json({ error: 'بیمار یافت نشد' });

  const templateId = req.body.output_template;
  let outputChecks;
  if (templateId) {
    const builtIn = standardOutputTemplates.find(template => template.id === templateId);
    if (builtIn) outputChecks = builtIn.checks;
    else {
      if (typeof templateId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(templateId)) {
        return res.status(400).json({ error: 'قالب خروجی معتبر نیست.' });
      }
      const { rows } = await pool.query('SELECT checks FROM visit_output_templates WHERE id = $1 AND clinician_id = $2', [templateId, req.user.sub]);
      if (!rows.length) return res.status(404).json({ error: 'قالب خروجی یافت نشد.' });
      outputChecks = rows[0].checks;
    }
  }
  const client = await pool.connect();
  let visitId;
  try {
    await client.query('BEGIN');
    const { rows: visitRows } = await client.query(
      `INSERT INTO visits (patient_id, clinician_id, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [patient_id, req.user.sub]
    );
    visitId = visitRows[0].id;
    await client.query(`INSERT INTO clinical_notes (visit_id, raw_input) VALUES ($1, $2)`, [visitId, raw_input]);
    await writeAuditLog({ entityType: 'visit', entityId: visitId, action: 'created', actorId: req.user.sub }, client);
    const previous = await getPreviousApprovedVisit(patient_id, visitId, client, req.user.sub);
    await enqueue('structure_visit', {
      visitId,
      specialty: req.user.specialty,
      rawInput: raw_input,
      templateChecks: outputChecks,
      previousVisitSummary: previous?.approved_content?.patient_summary || null,
    }, new Date(), client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  res.redirect(`/visits/${visitId}/review`);
});

visitsRouter.get('/visits/:id/status', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT v.status, cn.ai_draft IS NOT NULL AS ready, j.status AS job_status
     FROM visits v JOIN clinical_notes cn ON cn.visit_id = v.id
     LEFT JOIN LATERAL (
       SELECT status FROM jobs WHERE type = 'structure_visit' AND payload->>'visitId' = v.id::text
       ORDER BY created_at DESC LIMIT 1
     ) j ON true
     WHERE v.id = $1 AND v.clinician_id = $2`,
    [req.params.id, req.user.sub]
  );
  if (!rows.length) return res.status(404).json({ error: 'ویزیت یافت نشد' });
  const visit = rows[0];
  res.json({ status: visit.ready ? 'ready' : visit.job_status === 'failed' ? 'failed' : 'processing' });
});

visitsRouter.post('/visits/:id/retry', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT v.id FROM visits v JOIN clinical_notes cn ON cn.visit_id = v.id
       WHERE v.id = $1 AND v.clinician_id = $2 AND v.status = 'draft' AND cn.ai_draft IS NULL FOR UPDATE`,
      [req.params.id, req.user.sub]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'ویزیت قابل پردازش یافت نشد' });
    }
    const result = await client.query(
      `UPDATE jobs SET status = 'pending', attempts = 0, last_error = NULL,
         available_at = now(), updated_at = now()
       WHERE id = (SELECT id FROM jobs WHERE type = 'structure_visit' AND payload->>'visitId' = $1
         ORDER BY created_at DESC LIMIT 1)
       AND status = 'failed' AND updated_at < now() - interval '60 seconds' RETURNING id`,
      [req.params.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      res.set('Retry-After', '60');
      return res.status(409).json({ error: 'پردازش فعال است یا باید یک دقیقه صبر کنید.' });
    }
    await writeAuditLog({ entityType: 'visit', entityId: req.params.id, action: 'edited', actorId: req.user.sub, metadata: { source: 'processing_retry' } }, client);
    await client.query('COMMIT');
    res.json({ status: 'processing' });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

// ایشو #8: صفحهٔ بازبینی پیش‌نویس با ویرایش inline قبل از تأیید.
// ایشو #11: خلاصهٔ تغییرات از ویزیت قبلی در همین صفحه نمایش داده می‌شود.
visitsRouter.get('/visits/:id/review', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT v.id, v.patient_id, p.full_name AS patient_name, v.status, cn.raw_input, cn.ai_draft,
            cn.approved_content, cn.rag_insights
     FROM visits v
     JOIN clinical_notes cn ON cn.visit_id = v.id
     JOIN patients p ON p.id = v.patient_id
     WHERE v.id = $1 AND v.clinician_id = $2`,
    [req.params.id, req.user.sub]
  );
  const visit = rows[0];
  if (!visit) return renderErrorPage(res, 404, 'ویزیت یافت نشد.');

  const previous = await getPreviousApprovedVisit(visit.patient_id, visit.id, pool, req.user.sub);
  const currentNote = visit.status === 'approved' ? visit.approved_content : visit.ai_draft;
  const changesSincePrevious = currentNote ? diffVisits(currentNote, previous?.approved_content) : { hasPrevious: false };

  await writeAuditLog({ entityType: 'visit', entityId: visit.id, action: 'viewed', actorId: req.user.sub });

  res.render('visit-review', {
    visit,
    changesSincePrevious,
    workspace: buildReviewWorkspace(visit.raw_input, currentNote, previous?.approved_content),
    codeSuggestions: suggestCodes(currentNote),
    disclaimer: AI_DRAFT_DISCLAIMER,
    ddxDisclaimer: DIFFERENTIAL_DIAGNOSIS_DISCLAIMER,
  });
});

visitsRouter.get('/visits/:id/export', async (req, res) => {
  const { rows: [visit] } = await pool.query(`SELECT v.id, v.status, v.visit_date, v.patient_id,
    cn.approved_content, cn.approved_at FROM visits v JOIN clinical_notes cn ON cn.visit_id = v.id
    WHERE v.id = $1 AND v.clinician_id = $2`, [req.params.id, req.user.sub]);
  const wantsJson = req.query.format === 'json';
  if (!visit) return wantsJson ? res.status(404).json({ error: 'ویزیت یافت نشد.' }) : renderErrorPage(res, 404, 'ویزیت یافت نشد.');
  if (visit.status !== 'approved' || !visit.approved_content) {
    return wantsJson
      ? res.status(409).json({ error: 'فقط یادداشت تأییدشده قابل خروجی است.' })
      : renderErrorPage(res, 409, 'فقط یادداشت تأییدشده قابل خروجی است.');
  }
  await writeAuditLog({ entityType: 'visit', entityId: visit.id, actorId: req.user.sub, action: 'viewed',
    metadata: { source: 'approved_note_export', format: req.query.format === 'json' ? 'json' : 'clipboard_view' } });
  if (req.query.format === 'json') {
    res.attachment('tabibyar-approved-note.json');
    return res.json({ schemaVersion: 1, visitId: visit.id, patientId: visit.patient_id,
      visitDate: visit.visit_date, approvedAt: visit.approved_at, note: visit.approved_content });
  }
  res.render('visit-export', { visit, sections: approvedExportSections(visit.approved_content) });
});

// برگهٔ چاپی بیمار: نسخهٔ تأییدشده به زبان ساده، برای چاپ یا تحویل به بیمار.
// فقط ویزیت approved؛ پیش‌نویس هرگز برای بیمار چاپ نمی‌شود.
visitsRouter.get('/visits/:id/handout', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT v.id, v.status, v.visit_date, cn.approved_content, p.full_name AS patient_name,
            c.name AS clinic_name, cl.full_name AS clinician_name
     FROM visits v
     JOIN clinical_notes cn ON cn.visit_id = v.id
     JOIN patients p ON p.id = v.patient_id
     JOIN clinicians cl ON cl.id = v.clinician_id
     JOIN clinics c ON c.id = cl.clinic_id
     WHERE v.id = $1 AND v.clinician_id = $2`,
    [req.params.id, req.user.sub]
  );
  const visit = rows[0];
  if (!visit) return renderErrorPage(res, 404, 'ویزیت یافت نشد.');
  if (visit.status !== 'approved' || !visit.approved_content) {
    return renderErrorPage(res, 409, 'فقط ویزیت تأییدشده قابل چاپ برای بیمار است.');
  }

  const { rows: followUps } = await pool.query(
    'SELECT description, due_date, status FROM follow_up_items WHERE visit_id = $1 ORDER BY due_date NULLS LAST',
    [visit.id]
  );

  await writeAuditLog({
    entityType: 'visit', entityId: visit.id, action: 'viewed', actorId: req.user.sub,
    metadata: { source: 'patient_handout' },
  });

  res.render('visit-handout', { visit, followUps });
});

// ایشو #8 (ادامه): ذخیرهٔ ویرایش پزشک روی پیش‌نویس، بدون تأیید نهایی هنوز.
visitsRouter.post('/visits/:id/draft', async (req, res) => {
  const { edited } = req.body; // JSON string از فرم ویرایش inline
  let parsed;
  try {
    parsed = JSON.parse(edited);
  } catch {
    return res.status(400).json({ error: 'edited باید JSON معتبر باشد' });
  }
  const { valid, errors } = validateStructuredNote(parsed);
  if (!valid) return res.status(400).json({ error: 'ساختار نامعتبر', details: errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id
       FROM visits
       WHERE id = $1 AND clinician_id = $2 AND status IN ('draft', 'reviewed')
       FOR UPDATE`,
      [req.params.id, req.user.sub]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'ویزیت قابل ویرایش یافت نشد' });
    }

    await client.query(`UPDATE clinical_notes SET ai_draft = $2 WHERE visit_id = $1`, [
      req.params.id,
      JSON.stringify(parsed),
    ]);
    await client.query(`UPDATE visits SET status = 'reviewed' WHERE id = $1`, [req.params.id]);
    await writeAuditLog(
      { entityType: 'clinical_note', entityId: req.params.id, action: 'edited', actorId: req.user.sub },
      client
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  if (req.get('Accept') === 'application/json') return res.json({ status: 'ok' });
  res.redirect(`/visits/${req.params.id}/review`);
});

// ایشو #8 (نهایی) + #15: تأیید نهایی — approved_content فقط از این مسیر نوشته می‌شود
// و هم‌زمان یک ردیف audit با action='approved' درج می‌گردد (طبق قاعدهٔ schema.sql).
visitsRouter.post('/visits/:id/approve', async (req, res) => {
  let edited;
  if (req.body?.edited !== undefined) {
    try { edited = JSON.parse(req.body.edited); }
    catch { return res.status(400).json({ error: 'ساختار ویرایش نامعتبر است.' }); }
    if (!validateStructuredNote(edited).valid) return res.status(400).json({ error: 'ساختار ویرایش نامعتبر است.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT v.status, cn.ai_draft FROM clinical_notes cn
       JOIN visits v ON v.id = cn.visit_id
       WHERE v.id = $1 AND v.clinician_id = $2 FOR UPDATE`,
      [req.params.id, req.user.sub]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'ویزیت یافت نشد' });
    }
    if (!['draft', 'reviewed'].includes(rows[0].status) || !rows[0].ai_draft) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'پیش‌نویس آمادهٔ تأیید نیست' });
    }
    const approvedContent = edited ?? rows[0].ai_draft;
    const { valid, errors } = validateStructuredNote(approvedContent);
    if (!valid) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'پیش‌نویس ساختار نامعتبر دارد', details: errors });
    }
    await client.query(
      `UPDATE clinical_notes SET approved_content = $2, approved_at = now(), approved_by = $3
       WHERE visit_id = $1`,
      [req.params.id, JSON.stringify(approvedContent), req.user.sub]
    );
    await client.query(`UPDATE visits SET status = 'approved' WHERE id = $1`, [req.params.id]);
    for (const item of approvedContent.follow_up) {
      await client.query(
        `INSERT INTO follow_up_items (visit_id, description) VALUES ($1, $2)`,
        [req.params.id, item.description]
      );
    }
    await writeAuditLog(
      { entityType: 'visit', entityId: req.params.id, action: 'approved', actorId: req.user.sub,
        metadata: { changedKeyFactSectionsAtSignoff: changedKeyFacts(rows[0].ai_draft, approvedContent) } },
      client
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  if (req.get('Accept') === 'application/json') return res.json({ status: 'ok' });
  res.redirect(`/visits/${req.params.id}/review`);
});

// ایشو #16/#18: ارسال خلاصهٔ بیمار از طریق پیامک — فقط برای ویزیت approved مجاز است.
visitsRouter.post('/visits/:id/send-sms', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT v.status, cn.approved_content, p.phone, p.consent_recorded_at
     FROM visits v
     JOIN clinical_notes cn ON cn.visit_id = v.id
     JOIN patients p ON p.id = v.patient_id
     WHERE v.id = $1 AND v.clinician_id = $2`,
    [req.params.id, req.user.sub]
  );
  const visit = rows[0];
  if (!visit) return res.status(404).json({ error: 'ویزیت یافت نشد' });
  if (visit.status !== 'approved') {
    return res.status(409).json({ error: 'فقط ویزیت تأییدشده قابل ارسال به بیمار است' });
  }
  if (!visit.consent_recorded_at) {
    return res.status(409).json({ error: 'رضایت بیمار برای ارسال پیامک ثبت نشده است' });
  }
  const { valid, errors } = validateStructuredNote(visit.approved_content);
  if (!valid) {
    return res.status(409).json({ error: 'محتوای تأییدشده نامعتبر است', details: errors });
  }

  const content = visit.approved_content;
  const text = buildPatientSummarySMS({
    clinicName: 'طبیب‌یار',
    patientSummary: content.patient_summary,
    followUpItems: content.follow_up,
    warnings: content.warnings,
  });

  const provider = getSMSProvider();
  await provider.send(visit.phone, text);

  await writeAuditLog({
    entityType: 'visit',
    entityId: req.params.id,
    action: 'sent_to_patient',
    actorId: req.user.sub,
  });

  if (req.get('Accept') === 'application/json') return res.json({ status: 'ok' });
  res.redirect(`/visits/${req.params.id}/review`);
});

// ایشو #28: پرسش تعاملی پزشک از دستیار RAG — پاسخ فقط مبتنی بر پایگاه دانش داخلی
// است، هرگز تشخیص یا تجویز نمی‌دهد (services/rag/ragAgent.js).
visitsRouter.post('/visits/:id/ask', async (req, res) => {
  const { question } = req.body;
  if (!question?.trim()) return res.status(400).json({ error: 'question الزامی است' });

  const { rows } = await pool.query(
    'SELECT id FROM visits WHERE id = $1 AND clinician_id = $2',
    [req.params.id, req.user.sub]
  );
  if (!rows.length) return res.status(404).json({ error: 'ویزیت یافت نشد' });

  const result = await answerQuestion({ specialty: req.user.specialty, question });

  await writeAuditLog({
    entityType: 'visit',
    entityId: req.params.id,
    action: 'rag_query',
    actorId: req.user.sub,
    metadata: { question },
  });

  res.json(result);
});
