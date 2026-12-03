export const templateChecks = {
  blood_pressure: 'فشار خون', glucose: 'قند خون یا HbA1c', medication_changes: 'تغییرات دارو و دوز',
  lesion_site: 'محل ضایعه', duration: 'مدت و روند علائم', allergies: 'حساسیت دارویی',
  growth: 'قد و وزن کودک', caregiver: 'مشاهدات همراه کودک', vaccines: 'وضعیت واکسیناسیون', follow_up: 'برنامهٔ پیگیری',
};

export const standardOutputTemplates = [
  { id: 'output-chronic', label: 'پیگیری بیماری مزمن', checks: ['blood_pressure', 'glucose', 'medication_changes', 'follow_up'] },
  { id: 'output-skin', label: 'ارزیابی ضایعهٔ پوستی', checks: ['lesion_site', 'duration', 'allergies', 'follow_up'] },
  { id: 'output-pediatric', label: 'ویزیت کودک', checks: ['growth', 'caregiver', 'vaccines', 'follow_up'] },
];

export function validTemplateChecks(value) {
  const checks = Array.isArray(value) ? value : [value];
  return checks.length && checks.length <= 10 && checks.every(key => typeof key === 'string' && Object.hasOwn(templateChecks, key)) ? [...new Set(checks)] : [];
}

export function outputTemplateGuidance(checks) {
  const labels = validTemplateChecks(checks).map(key => templateChecks[key]);
  return labels.length ? `\nقالب خروجی انتخاب‌شده: ${labels.join('، ')}. موارد مستند را در بخش مناسب یادداشت بیاور. هر مورد غایب را با نام و عبارت «ثبت نشده» در missing_or_ambiguous ذکر کن؛ چیزی حدس نزن.` : '';
}
