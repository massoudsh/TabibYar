import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import ejs from 'ejs';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { issueToken } from '../src/lib/auth.js';
import { toJalaliString, visitStatusLabels, visitStatusLabel } from '../src/lib/locale.js';

const views = fileURLToPath(new URL('../views/', import.meta.url));

test('HTTP security, rendering, health and async error boundaries', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const query = pool.query;
  try {
    const login = await fetch(`${url}/login`, { headers: { Cookie: 'broken=%' } });
    assert.equal(login.status, 200);
    const html = await login.text();
    assert.match(html, /name="_csrf"/);
    assert.match(login.headers.get('content-security-policy'), /script-src 'self'/);
    assert.doesNotMatch(login.headers.get('content-security-policy'), /unsafe-inline/);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const token = decodeURIComponent(cookie.split('=')[1]);
    const warn = console.warn;
    const events = [];
    let rejected;
    try {
      console.warn = event => events.push(JSON.parse(event));
      rejected = await fetch(`${url}/logout`, { method: 'POST', headers: { Cookie: cookie } });
    } finally {
      console.warn = warn;
    }
    assert.equal(rejected.status, 403);
    assert.deepEqual(events, [{ event: 'csrf_rejected', requestId: rejected.headers.get('x-request-id') }]);
    assert.equal((await fetch(`${url}/logout`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': 'é'.repeat(32) } })).status, 403);
    const logout = await fetch(`${url}/logout`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'X-CSRF-Token': token } });
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get('location'), '/login');
    assert.equal((await fetch(`${url}/dashboard`, { redirect: 'manual' })).status, 302);
    assert.equal((await fetch(`${url}/health/live`)).status, 200);
    const robots = await fetch(`${url}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Disallow: \/dashboard/);
    const icon = await fetch(`${url}/favicon.ico`, { redirect: 'manual' });
    assert.equal(icon.status, 301);
    assert.equal(icon.headers.get('location'), '/favicon.svg');
    assert.equal((await fetch(`${url}/favicon.svg`)).status, 200);
    const missing = await fetch(`${url}/no-such-page`, { headers: { Accept: 'text/html' } });
    assert.equal(missing.status, 404);
    const missingHtml = await missing.text();
    assert.match(missingHtml, /class="glass-strong error-card"/);
    assert.match(missingHtml, /این صفحه پیدا نشد/);
    const missingJson = await fetch(`${url}/no-such-page`, { headers: { Accept: 'application/json' } });
    assert.equal(missingJson.status, 404);
    assert.deepEqual(await missingJson.json(), { error: 'یافت نشد' });
    pool.query = async () => { throw new Error('private clinical data'); };
    assert.equal((await fetch(`${url}/health/ready`)).status, 503);
    const failure = await fetch(`${url}/login`, {
      method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '09120000000', password: 'synthetic' }),
    });
    assert.equal(failure.status, 500);
    assert.doesNotMatch(await failure.text(), /private clinical data/);
    pool.query = async () => ({ rows: [{ ok: 1 }] });
    assert.equal((await fetch(`${url}/health/ready`)).status, 200);
    assert.equal((await fetch(`${url}/health/live`)).status, 200);
  } finally {
    pool.query = query;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('draft status is clinician-scoped and exposes no clinical content', async () => {
  const secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'synthetic-test-secret-not-for-production';
  const token = issueToken({ id: 'doctor', clinic_id: 'clinic', role: 'physician', specialty: 'internal_medicine' });
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const query = pool.query;
  try {
    const url = `http://127.0.0.1:${server.address().port}/visits/synthetic/status`;
    pool.query = async (sql, args) => {
      assert.match(sql, /v.clinician_id = \$2/);
      assert.deepEqual(args, ['synthetic', 'doctor']);
      return { rows: [{ ready: false, job_status: 'failed', raw_input: 'private' }] };
    };
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    assert.deepEqual(await response.json(), { status: 'failed' });
    pool.query = async () => ({ rows: [] });
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })).status, 404);
    assert.equal((await fetch(url, { headers: { Accept: 'application/json' } })).status, 401);
  } finally {
    pool.query = query;
    if (secret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = secret;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('all screens render with empty fixtures and shared security locals', async () => {
  const common = { user: { role: 'physician' }, csrfToken: 'a'.repeat(32), toJalaliString, visitStatusLabels, visitStatusLabel };
  const fixtures = {
    login: { error: null },
    'visits-list': { visits: [], filter: 'pending', counts: { pending: 0, approved: 0, total: 0 } },
    '404': { message: '' },
    error: { status: 500, message: '' },
    dashboard: { summary: { today_visits: 0, pending_reviews: 0, open_follow_ups: 0, patients_count: 0 }, followUps: [], recentVisits: [], trend: [], trendMax: 1 },
    'patients-list': { patients: [], query: '' },
    'patient-new': { consentText: 'رضایت آزمایشی' },
    'patient-history': {
      patient: { id: 'synthetic', full_name: 'آزمایشی', phone: '', consent_recorded_at: null }, visits: [],
      brief: { lastApproved: null, activeMedications: [], openFollowUps: [], alerts: [], visitCount: 0 }, timeline: [],
    },
    'visit-new': { patients: [], specialty: 'internal_medicine', templates: [{ label: 'قالب', text: '</script><script>bad()</script>' }] },
    'follow-ups': { followUps: [] },
    appointments: { day: '2026-12-21', today: '2026-12-21', bookingDay: '2026-12-21', shiftDay: (day) => day,
      atTehran: (day, time = '00:00') => new Date(`${day}T${time}:00+03:30`), timeInTehran: () => '۰۹:۰۰',
      durations: [15, 30, 45, 60], appointmentLabels: { booked: 'ثبت‌شده' }, entries: [], waiting: [], patients: [],
      now: new Date(), selectedPatient: '', slots: [], selectedTime: '', message: '', saved: false },
    analytics: { metrics: { visits_last_30_days: 0, approved_notes_last_30_days: 0, unchanged_approvals_last_30_days: 0, average_approval_minutes: 0, sms_sent_last_30_days: 0, follow_ups_completed: 0, follow_ups_total: 0 } },
    'visit-review': { visit: { id: 'synthetic', status: 'draft', ai_draft: null }, changesSincePrevious: { hasPrevious: false }, disclaimer: 'پیش‌نویس', ddxDisclaimer: 'پیش‌نویس', workspace: { claims: [], changes: [], sources: [] }, codeSuggestions: [] },
    'visit-export': { visit: { id: 'synthetic' }, sections: [{ title: 'شرح‌حال', text: '<script>bad()</script>' }, { title: 'داروها', text: 'دارو' }] },
    'visit-handout': { visit: { id: 'synthetic', patient_name: 'آزمایشی', clinic_name: 'کلینیک', clinician_name: 'پزشک', visit_date: '2026-11-14', approved_content: { patient_summary: 'خلاصه', medications: [], warnings: [] } }, followUps: [] },
  };
  for (const [name, data] of Object.entries(fixtures)) {
    const html = await ejs.renderFile(`${views}${name}.ejs`, { ...common, ...data });
    assert.match(html, /<main/);
    assert.doesNotMatch(html, /<script>/);
  }
  const populated = await ejs.renderFile(`${views}visit-new.ejs`, { ...common, ...fixtures['visit-new'], patients: [{ id: 'synthetic', full_name: 'آزمایشی' }] });
  assert.doesNotMatch(populated, /<script>bad/);
  assert.match(populated, /data-text="&lt;/);
  const approved = await ejs.renderFile(`${views}visit-review.ejs`, {
    ...common, ...fixtures['visit-review'],
    visit: { id: 'synthetic', status: 'approved', ai_draft: { history: 'outdated' }, approved_content: { history: 'approved snapshot' } },
  });
  assert.match(approved, /<fieldset disabled>/);
  assert.match(approved, /approved snapshot/);
  assert.doesNotMatch(approved, /outdated/);
  const reviewed = await ejs.renderFile(`${views}visit-review.ejs`, {
    ...common, ...fixtures['visit-review'],
    visit: { id: 'synthetic', status: 'draft', ai_draft: { history: 'شرح حال', findings: 'یافته', treatment_plan: 'درمان', patient_summary: 'خلاصه' } },
    workspace: { claims: [{ title: 'شرح‌حال', text: 'سرفه', source: 0 }], changes: [], sources: ['بیمار از دو هفته پیش سرفه دارد'] },
    codeSuggestions: [{ code: 'J45.9', label: 'آسم، نامشخص', matched: ['سرفه'] }],
  });
  assert.match(reviewed, /href="#source-0"/);
  assert.match(reviewed, /بیمار از دو هفته پیش سرفه دارد/);
  assert.match(reviewed, /class="coding-box"/);
  assert.match(reviewed, /J45\.9/);
  assert.doesNotMatch(reviewed, /برگهٔ چاپی بیمار/);
  const briefHistory = await ejs.renderFile(`${views}patient-history.ejs`, {
    ...common, ...fixtures['patient-history'],
    patient: { id: 'synthetic', full_name: 'آزمایشی', phone: '', consent_recorded_at: null },
    brief: {
      lastApproved: { id: 'v1', visit_date: '2026-11-10', approved_content: { patient_summary: 'خلاصهٔ قبلی' } },
      activeMedications: [{ name: 'متفورمین', dosage: '۵۰۰ میلی‌گرم' }],
      openFollowUps: [{ description: 'آزمایش قند ناشتا', due_date: '2026-12-01' }],
      alerts: [{ description: 'افزایش فشار خون', created_at: '2026-11-10' }],
      visitCount: 1,
    },
    timeline: [{ action: 'approved', entity_type: 'visit', created_at: '2026-11-10' }],
  });
  assert.match(briefHistory, /class="brief-panel"/);
  assert.match(briefHistory, /متفورمین/);
  assert.match(briefHistory, /آزمایش قند ناشتا/);
  assert.match(briefHistory, /class="timeline"/);
  assert.match(briefHistory, /تأیید نهایی/);
  const picker = await ejs.renderFile(`${views}visit-new.ejs`, {
    ...common, ...fixtures['visit-new'],
    patients: Array.from({ length: 12 }, (_, index) => ({ id: `p${index}`, full_name: `بیمار ${index}` })),
  });
  assert.match(picker, /data-filter-target="patient_id"/);
  assert.match(picker, /aria-controls="patient_id"/);
  assert.match(picker, /<select id="patient_id" name="patient_id" required>/);
  const shortPicker = await ejs.renderFile(`${views}visit-new.ejs`, { ...common, ...fixtures['visit-new'], patients: [{ id: 'p1', full_name: 'آزمایشی' }] });
  assert.doesNotMatch(shortPicker, /data-filter-target="patient_id"/);
  const consentForm = await ejs.renderFile(`${views}patient-new.ejs`, { ...common, ...fixtures['patient-new'] });
  assert.match(consentForm, /class="check-card"/);
  assert.match(consentForm, /<select id="consent_channel" name="consent_channel">/);
  const exportPicker = await ejs.renderFile(`${views}visit-export.ejs`, { ...common, ...fixtures['visit-export'] });
  assert.match(exportPicker, /class="check-card export-choice"/);
  assert.match(exportPicker, /data-select-all/);
  assert.match(exportPicker, /data-select-none/);
  assert.doesNotMatch(exportPicker, /<script>bad/);
  const approvedHandout = await ejs.renderFile(`${views}visit-review.ejs`, {
    ...common, ...fixtures['visit-review'],
    visit: { id: 'v1', status: 'approved', ai_draft: { history: 'approved snapshot' }, approved_content: { history: 'approved snapshot' } },
  });
  assert.match(approvedHandout, /href="\/visits\/v1\/handout"/);
  const trend = await ejs.renderFile(`${views}dashboard.ejs`, {
    ...common, ...fixtures.dashboard,
    trend: [{ day: '2026-11-13', visits: 4, approved: 2 }, { day: '2026-11-14', visits: 0, approved: 0 }],
    trendMax: 4,
  });
  assert.match(trend, /class="bar bar-visits" x="2" y="0" width="9" height="100"/);
  assert.match(trend, /class="bar bar-approved" x="13" y="100" width="9" height="0"/);
  assert.match(trend, /<table class="visually-hidden">/);
  assert.doesNotMatch(trend, /<script>/);
  const demoHeader = await ejs.renderFile(`${views}partials/header.ejs`, { ...common, section: 'dashboard', demoMode: true });
  assert.match(demoHeader, /class="demo-banner"/);
  const demoLogin = await ejs.renderFile(`${views}login.ejs`, { ...common, error: null, demoMode: true, demoCredentials: { phone: '09120000000', password: 'Demo@TabibYar1405' } });
  assert.match(demoLogin, /09120000000/);
  assert.doesNotMatch(await ejs.renderFile(`${views}login.ejs`, { ...common, error: null, demoMode: false, demoCredentials: null }), /demo-hint/);
  const header = await ejs.renderFile(`${views}partials/header.ejs`, { ...common, section: 'dashboard' });
  assert.match(header, /aria-current="page"/);
  assert.doesNotMatch(header, /demo-banner/);
  assert.doesNotMatch(header, /aria-current=&#/);

  const appointmentHtml = await ejs.renderFile(`${views}appointments.ejs`, {
    ...common, ...fixtures.appointments,
    patients: [{ id: '8d036c3e-2723-4a08-9d82-435759a2ebef', full_name: '<script>bad()</script>' }],
    selectedPatient: '8d036c3e-2723-4a08-9d82-435759a2ebef', selectedTime: '09:00',
    slots: [{ time: '09:00', label: '۰۹:۰۰' }],
    entries: [{ id: 'entry-1', patient_id: 'patient-1', full_name: 'بیمار آزمایشی', status: 'booked',
      starts_at: '2026-12-21T05:30:00Z', ends_at: '2026-12-21T06:00:00Z', revision: 3 }],
    waiting: [{ id: 'entry-2', patient_id: 'patient-2', full_name: 'بیمار در صف', created_at: '2026-12-20T05:30:00Z', revision: 0 }],
  });
  assert.match(appointmentHtml, /name="revision" value="3"/);
  assert.match(appointmentHtml, /value="09:00"/);
  assert.match(appointmentHtml, /formnovalidate/);
  assert.doesNotMatch(appointmentHtml, /<script>bad/);
  assert.doesNotMatch(appointmentHtml, /<script>/);
});

test('auth is scoped per router: unknown paths return 404 and /admin stays admin-only', async () => {
  const secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'synthetic-test-secret-not-for-production';
  const physician = issueToken({ id: 'doctor', clinic_id: 'clinic', role: 'physician', specialty: 'internal_medicine' });
  const admin = issueToken({ id: 'admin', clinic_id: 'clinic', role: 'admin', specialty: 'internal_medicine' });
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const query = pool.query;
  try {
    const unknownJson = await fetch(`${base}/no-such-page`, { headers: { Authorization: `Bearer ${physician}`, Accept: 'application/json' } });
    assert.equal(unknownJson.status, 404);
    assert.deepEqual(await unknownJson.json(), { error: 'یافت نشد' });
    const unknownHtml = await fetch(`${base}/no-such-page`, { headers: { Authorization: `Bearer ${physician}`, Accept: 'text/html' } });
    assert.equal(unknownHtml.status, 404);
    assert.match(await unknownHtml.text(), /این صفحه پیدا نشد/);
    const forbidden = await fetch(`${base}/admin/analytics`, { headers: { Authorization: `Bearer ${physician}`, Accept: 'application/json' } });
    assert.equal(forbidden.status, 403);
    const anonymous = await fetch(`${base}/admin/analytics`, { headers: { Accept: 'application/json' } });
    assert.equal(anonymous.status, 401);
    pool.query = async () => ({ rows: [{ visits_last_30_days: 0, approved_notes_last_30_days: 0, unchanged_approvals_last_30_days: 0,
      average_approval_minutes: 0, sms_sent_last_30_days: 0, follow_ups_completed: 0, follow_ups_total: 0 }] });
    const allowed = await fetch(`${base}/admin/analytics`, { headers: { Authorization: `Bearer ${admin}`, Accept: 'text/html' } });
    assert.equal(allowed.status, 200);
  } finally {
    pool.query = query;
    if (secret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = secret;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
