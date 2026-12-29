import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authRouter } from './routes/auth.routes.js';
import { patientsRouter } from './routes/patients.routes.js';
import { visitsRouter } from './routes/visits.routes.js';
import { dashboardRouter } from './routes/dashboard.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { appointmentsRouter, appointmentConfirmRouter } from './routes/appointments.routes.js';
import { securityMiddleware, csrfProtection, normalizeIdentityFields } from './middleware/security.js';
import { toJalaliString, visitStatusLabels, visitStatusLabel } from './lib/locale.js';
import { prefersJson } from './lib/httpError.js';
import { asyncHandler } from './lib/asyncHandler.js';
import { pool } from './db/pool.js';
import { isDemoMode } from './lib/config.js';
import { DEFAULT_DEMO_PHONE, DEFAULT_DEMO_PASSWORD } from './db/seed-demo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const routers = [authRouter, appointmentsRouter, appointmentConfirmRouter, dashboardRouter, patientsRouter, visitsRouter, adminRouter];
// Express 4 needs promise rejection forwarding on each registered route handler.
for (const router of routers) {
  for (const layer of router.stack) {
    if (layer.route) {
      for (const handler of layer.route.stack) handler.handle = asyncHandler(handler.handle);
    }
  }
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '../views'));
  app.locals.toJalaliString = toJalaliString;
  app.locals.visitStatusLabels = visitStatusLabels;
  app.locals.visitStatusLabel = visitStatusLabel;
  // حالت دمو: نوار هشدار در همهٔ صفحه‌ها و راهنمای ورود در صفحهٔ لاگین.
  app.locals.demoMode = isDemoMode();
  app.locals.demoCredentials = app.locals.demoMode
    ? { phone: process.env.DEMO_PHONE || DEFAULT_DEMO_PHONE, password: process.env.DEMO_PASSWORD || DEFAULT_DEMO_PASSWORD }
    : null;
  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID();
    res.locals.requestId = req.requestId;
    res.set('X-Request-ID', res.locals.requestId);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'");
    if (process.env.NODE_ENV === 'production') res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.static(path.join(__dirname, '../public')));
  app.use(express.urlencoded({ extended: false, limit: '350kb' }));
  app.use(express.json({ limit: '100kb' }));
  app.use(securityMiddleware());
  app.use(csrfProtection);
  app.use(normalizeIdentityFields);
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get(['/health', '/health/live'], (_req, res) => res.json({ status: 'ok' }));
  app.get('/favicon.ico', (_req, res) => res.redirect(301, '/favicon.svg'));
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nAllow: /login\nDisallow: /dashboard\nDisallow: /visits\nDisallow: /patients\nDisallow: /follow-ups\nDisallow: /appointments\nDisallow: /admin\nDisallow: /health\n');
  });
  app.get('/health/ready', asyncHandler(async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  }));
  app.get('/', (_req, res) => res.redirect('/dashboard'));
  // مسیر عمومی تأیید/لغو نوبت با توکن؛ باید پیش از روترهای احراز هویت‌شده ثبت شود ولی خودش هم
  // احراز هویت نمی‌خواهد؛ محدودیت نرخ در خود مسیر اعمال می‌شود.
  app.use(appointmentConfirmRouter);
  for (const router of routers) app.use(router);
  app.use((req, res) => {
    if (prefersJson(req)) return res.status(404).json({ error: 'یافت نشد' });
    res.status(404).render('404', { message: '' });
  });
  app.use((err, req, res, _next) => {
    const status = [400, 413].includes(err.status) ? err.status : 500;
    console.error(JSON.stringify({ event: 'request_failed', requestId: res.locals.requestId, status }));
    if (res.headersSent) return _next(err);
    const message = status === 413
      ? 'حجم درخواست بیش از حد مجاز است.'
      : status === 400
        ? 'درخواست نامعتبر است. ورودی‌ها را بررسی کنید و دوباره تلاش کنید.'
        : 'درخواست انجام نشد. دوباره تلاش کنید.';
    if (prefersJson(req)) return res.status(status).json({ error: message });
    res.status(status).render('error', { status, message });
  });
  return app;
}
