import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { appointmentsRouter } from '../src/routes/appointments.routes.js';
import { pool } from '../src/db/pool.js';
import { appointmentWindow, greetingInTehran, shiftDay, suggestedSlots, tehranDateTimeFromInput, timeInTehran, todayInTehran, validDay } from '../src/services/appointments.js';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

const now = new Date('2026-01-01T07:00:00Z');
const future = shiftDay(todayInTehran(), 2);
test('schedule input handles Tehran clock, Persian digits and day boundaries without wrapping', () => {
  assert.equal(validDay('۱۴۰۵'), null);
  assert.equal(validDay('۲۰۲۶-۱۲-۲۰'), '2026-12-20');
  assert.equal(validDay('2026-02-30'), null);
  assert.equal(validDay('2026-02-29'), null);
  assert.equal(validDay('2028-02-29'), '2028-02-29');
  const w = appointmentWindow({ day: '۲۰۲۶-۱۲-۲۰', time: '۱۳:۳۰', duration: '۳۰' }, now);
  assert.equal(w.start.toISOString(), '2026-12-20T10:00:00.000Z');
  assert.equal(w.end.toISOString(), '2026-12-20T10:30:00.000Z');
  assert.equal(timeInTehran(w.start), '۱۳:۳۰');
  assert.equal(appointmentWindow({ day: '2026-12-20', time: '23:45', duration: 30 }, now), null);
  assert.equal(appointmentWindow({ day: '2026-12-20', time: '09:00', duration: 25 }, now), null);
  assert.equal(appointmentWindow({ day: '2026-12-20', time: '10:00', duration: 30 }, new Date('2026-12-20T06:30:00Z')), null);
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDay('2028-03-01', -1), '2028-02-29');
});

test('greeting follows Tehran clock and reminder input parses as Tehran time', () => {
  assert.equal(greetingInTehran(new Date('2026-01-01T07:00:00Z')), 'صبح بخیر');
  assert.equal(greetingInTehran(new Date('2026-01-01T10:00:00Z')), 'روز بخیر');
  assert.equal(greetingInTehran(new Date('2026-01-01T14:00:00Z')), 'عصر بخیر');
  assert.equal(greetingInTehran(new Date('2026-01-01T18:00:00Z')), 'شب بخیر');
  assert.equal(tehranDateTimeFromInput('2026-12-20T09:00').toISOString(), '2026-12-20T05:30:00.000Z');
  assert.equal(tehranDateTimeFromInput('۲۰۲۶-۱۲-۲۰T۰۹:۳۰').toISOString(), '2026-12-20T06:00:00.000Z');
  assert.equal(tehranDateTimeFromInput('2099-01-01T12:00:00Z').toISOString(), '2099-01-01T12:00:00.000Z');
  assert.equal(tehranDateTimeFromInput('2026-02-30T09:00'), null);
  assert.equal(tehranDateTimeFromInput('2026-12-20 09:00'), null);
  assert.equal(tehranDateTimeFromInput(''), null);
});

test('suggested slots do not overlap booked appointments or autumn DST', () => {
  // Iran has no DST since 2022, even on the old autumn transition dates.
  assert.equal(appointmentWindow({ day: '2026-09-21', time: '09:00', duration: 30 }, now).start.toISOString(), '2026-09-21T05:30:00.000Z');
  const day = '2026-12-21';
  const slots = suggestedSlots(day, [
    { status: 'booked', starts_at: '2026-12-21T05:30:00Z', ends_at: '2026-12-21T06:00:00Z' },
    { status: 'cancelled', starts_at: '2026-12-21T07:00:00Z', ends_at: '2026-12-21T07:30:00Z' },
  ], now);
  assert.ok(!slots.some(s => s.time === '09:00'));
  assert.ok(slots.some(s => s.time === '09:30'));
  assert.ok(slots.some(s => s.time === '10:30'), 'cancelled slot is released');
  assert.ok(slots.every(s => s.time >= '09:00' && s.time <= '16:30'));
});

function response() {
  return { code: 200, headers: {}, status(code) { this.code = code; return this; }, send(body) { this.body = body; return this; },
    render(view, data) { this.view = view; this.viewData = data; return this; },
    redirect(code, target) { this.code = code; this.target = target; return this; } };
}
const handler = (method, path) => appointmentsRouter.stack.find(l => l.route?.path === path && l.route.methods[method]).route.stack.at(-1).handle;

function fakePool(rows = [{ id: 'record-1' }], fail) {
  const calls = [];
  const client = { query: async (sql, args = []) => {
    calls.push({ sql, args });
    if (/INSERT INTO audit_logs/.test(sql)) return { rows: [] };
    if (fail && /UPDATE appointments|INSERT INTO appointments/.test(sql)) throw fail;
    if (/INSERT INTO appointments|UPDATE appointments/.test(sql)) return { rows };
    return { rows: [] };
  }, release() { calls.push({ released: true }); } };
  return { calls, connect: async () => client };
}
async function run(method, path, body, { rows, fail } = {}) {
  const query = pool.query, connect = pool.connect;
  const fake = fakePool(rows, fail);
  pool.connect = fake.connect;
  try {
    const res = response();
    await handler(method, path)({ params: { id: '79b1dc68-4e92-46a7-96bf-71d264deda01' }, body, user: { sub: 'doctor', clinicId: 'clinic' }, requestId: 'request' }, res);
    return { res, calls: fake.calls };
  } finally { pool.query = query; pool.connect = connect; }
}

test('booking is clinic-scoped, atomic, waitlist needs no clock, and conflicts use a safe retry', async () => {
  const patient = '8d036c3e-2723-4a08-9d82-435759a2ebef';
  let r = await run('post', '/appointments', { patient_id: patient, intent: 'wait', day: '2026-12-20' });
  assert.equal(r.res.code, 303);
  assert.match(r.calls[0].sql, /BEGIN/);
  assert.match(r.calls[1].sql, /FROM patients p WHERE p\.id = \$2 AND p\.clinic_id = \$3/);
  assert.deepEqual(r.calls[1].args.slice(1), [patient, 'clinic', 'waiting', null, null]);
  assert.match(r.calls[2].sql, /INSERT INTO audit_logs/);
  assert.match(r.calls[3].sql, /COMMIT/);
  assert.ok(r.calls.some(c => c.released));
  assert.doesNotMatch(r.res.target, /undefined/);

  r = await run('post', '/appointments', { patient_id: patient, intent: 'book', day: '2026-12-20', time: '26:00', duration: 30 });
  assert.equal(r.res.target, '/appointments?day=2026-12-20&result=invalid');
  assert.equal(r.calls.length, 0);
  r = await run('post', '/appointments', { patient_id: '../bad', intent: 'book' });
  assert.equal(r.res.code, 400);

  r = await run('post', '/appointments', { patient_id: patient, intent: 'book', day: future, time: '۰۹:۰۰', duration: '۳۰' });
  assert.equal(r.res.target, `/appointments?day=${future}&result=saved`);
  assert.equal(r.calls[1].args[4].toISOString(), `${future}T05:30:00.000Z`);

  for (const [error, expected] of [['23P01', 'overlap'], ['23505', 'duplicate']]) {
    const fail = Object.assign(new Error(), { code: error, constraint: 'appointments_one_waiting' });
    r = await run('post', '/appointments', { patient_id: patient, intent: 'book', day: future, time: '09:00', duration: 30 }, { fail });
    assert.equal(r.res.target, `/appointments?day=${future}&result=${expected}`);
    assert.ok(r.calls.some(c => c.sql === 'ROLLBACK'));
    assert.ok(!r.calls.some(c => /INSERT INTO audit_logs|COMMIT/.test(c.sql)));
  }
});

test('resubmitting or using a stale tab cannot move a slot or transition twice', async () => {
  const id = '79b1dc68-4e92-46a7-96bf-71d264deda01';
  for (const [method, path, body] of [
    ['post', '/appointments/:id/schedule', { revision: '0', day: future, time: '09:00', duration: 30 }],
    ['post', '/appointments/:id/status', { revision: '0', status: 'cancelled', day: future }],
  ]) {
    let r = await run(method, path, body, { rows: [] });
    assert.equal(r.res.target, `/appointments?day=${future}&result=stale`);
    assert.ok(!r.calls.some(c => /INSERT INTO audit_logs/.test(c.sql)));
    assert.match(r.calls[1].sql, /a\.revision = \$6/);
    r = await run(method, path, { ...body, revision: '1' });
    assert.equal(r.res.target, `/appointments?day=${future}&result=saved`);
    assert.ok(r.calls.some(c => /INSERT INTO audit_logs/.test(c.sql)));
    assert.equal(r.calls[1].args[0], id);
    assert.equal(r.calls[1].args[1], 'doctor');
  }
  let r = await run('post', '/appointments/:id/schedule', { revision: 'x', day: future, time: '09:00', duration: 30 });
  assert.equal(r.res.code, 400);
  r = await run('post', '/appointments/:id/status', { revision: '0', status: 'waiting', day: '2026-12-21' });
  assert.equal(r.res.code, 400);
});

test('PostgreSQL constraints block overlapping bookings and duplicate wait entries', async t => {
  const db = new PGlite({ extensions: { btree_gist } });
  t.after(() => db.close());
  const migration = await fs.readFile(new URL('../src/db/migrations/007_appointments.sql', import.meta.url), 'utf8');
  await db.exec(`CREATE TABLE clinicians (id uuid PRIMARY KEY); CREATE TABLE patients (id uuid PRIMARY KEY);
    INSERT INTO clinicians VALUES ('00000000-0000-0000-0000-000000000001'), ('00000000-0000-0000-0000-000000000002');
    INSERT INTO patients VALUES ('00000000-0000-0000-0000-000000000011'), ('00000000-0000-0000-0000-000000000012');`);
  await db.exec(migration);
  const insert = (doctor, patient, status, start, end) => db.query(
    'INSERT INTO appointments (clinician_id, patient_id, status, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5)',
    [doctor, patient, status, start, end]);
  const d1 = '00000000-0000-0000-0000-000000000001', d2 = '00000000-0000-0000-0000-000000000002';
  const p1 = '00000000-0000-0000-0000-000000000011', p2 = '00000000-0000-0000-0000-000000000012';
  await insert(d1, p1, 'booked', '2026-12-21T09:00Z', '2026-12-21T09:30Z');
  await assert.rejects(insert(d1, p2, 'booked', '2026-12-21T09:15Z', '2026-12-21T09:45Z'), /appointments_clinician_id_tstzrange_excl/);
  await assert.rejects(insert(d2, p1, 'booked', '2026-12-21T09:15Z', '2026-12-21T09:45Z'), /appointments_patient_id_tstzrange_excl/);
  await insert(d1, p2, 'booked', '2026-12-21T09:30Z', '2026-12-21T10:00Z');
  await insert(d1, p1, 'cancelled', '2026-12-21T09:00Z', '2026-12-21T09:30Z');
  await insert(d2, p1, 'waiting', null, null);
  await insert(d1, p1, 'waiting', null, null);
  await assert.rejects(insert(d1, p1, 'waiting', null, null), /appointments_one_waiting/);
  await insert(d1, p2, 'waiting', null, null);
  await assert.rejects(db.query(`UPDATE appointments SET status = 'booked', starts_at = '2026-12-21T09:00Z', ends_at = '2026-12-21T09:30Z'
    WHERE clinician_id = $1 AND patient_id = $2 AND status = 'waiting'`, [d1, p2]), /appointments_clinician_id_tstzrange_excl/);
  await db.query(`UPDATE appointments SET status = 'cancelled' WHERE clinician_id = $1 AND patient_id = $2 AND status = 'booked'`, [d1, p1]);
  await insert(d1, p2, 'booked', '2026-12-21T09:00Z', '2026-12-21T09:30Z');
});
