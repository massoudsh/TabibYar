// پاسخ یکدست خطا: مرورگرها صفحهٔ خطای فارسی می‌بینند و کلاینت‌های JSON همان بدنهٔ JSON را می‌گیرند.
export function prefersJson(req) {
  const accept = req.get('accept') || '';
  return accept.includes('application/json') && !accept.includes('text/html');
}

export function renderErrorPage(res, status, message) {
  return res.status(status).render('error', { status, message });
}
