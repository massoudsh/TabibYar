import { normalizeDigits } from '../lib/locale.js';

const normalize = (text) => normalizeDigits(text).normalize('NFC').replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/[\s‌]+/g, ' ').trim().toLowerCase();
const sentences = (text = '') => text.split(/\n+|(?<=[؟!?؛])|(?<=\.)(?![\p{L}\p{N}])/u).map(s => s.trim()).filter(Boolean);
const comparable = (text) => normalize(text).replace(/[.؛!]$/u, '').trim();

export const reviewSections = {
  history: 'شرح‌حال', findings: 'یافته‌ها', differential_diagnosis_draft: 'تشخیص‌های احتمالی (پیش‌نویس)',
  treatment_plan: 'برنامهٔ درمان', medications: 'داروها', follow_up: 'پیگیری‌ها',
  warnings: 'هشدارها', patient_summary: 'خلاصه برای بیمار',
};

function entries(note, section) {
  const value = note?.[section];
  if (typeof value === 'string') return sentences(value);
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => typeof item === 'string' ? sentences(item) :
    section === 'medications' ? [[item.name, item.dosage, item.instructions].filter(Boolean).join(' — ')] :
      [[item.description, item.due_hint].filter(Boolean).join(' — ')]);
}

export function buildReviewWorkspace(rawInput, note, previous) {
  const sources = sentences(rawInput || '');
  const normalizedSources = sources.map(comparable);
  const claims = Object.entries(reviewSections).flatMap(([key, title]) => entries(note, key).map(text => {
    const normalized = comparable(text);
    // Match whole passages only; a substring could omit negation or dosage context.
    const source = normalized ? normalizedSources.indexOf(normalized) : -1;
    return { title, text, source, priority: ['findings', 'medications', 'warnings', 'follow_up'].includes(key) };
  }));
  claims.sort((a, b) => Number(b.priority) - Number(a.priority));
  const changes = previous ? ['medications', 'follow_up'].flatMap(key => {
    const before = entries(previous, key);
    const after = entries(note, key);
    const removed = before.filter(text => !after.some(item => normalize(text) === normalize(item)));
    const added = after.filter(text => !before.some(item => normalize(text) === normalize(item)));
    return removed.length || added.length ? [{ title: reviewSections[key], removed, added }] : [];
  }) : [];
  return { sources, claims, changes };
}

export function approvedExportSections(note) {
  return Object.entries(reviewSections).flatMap(([key, title]) => {
    const value = note[key];
    const lines = typeof value === 'string' ? [value.trim()].filter(Boolean) :
      Array.isArray(value) && value.every(item => typeof item === 'string') ? value.filter(Boolean) : entries(note, key);
    return lines.length ? [{ key, title, text: lines.join('\n') }] : [];
  });
}
