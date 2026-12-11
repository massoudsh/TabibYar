(() => {
  const panel = document.getElementById('export-sections');
  const button = panel?.querySelector('[data-copy]');
  if (!button) return;
  const status = panel.querySelector('[data-copy-status]');
  const boxes = [...panel.querySelectorAll('[data-export-section] input')];
  const choose = checked => boxes.forEach(box => { box.checked = checked; });
  panel.querySelector('[data-select-all]')?.addEventListener('click', () => choose(true));
  panel.querySelector('[data-select-none]')?.addEventListener('click', () => choose(false));
  const fallback = panel.querySelector('[data-copy-fallback]');
  button.addEventListener('click', async () => {
    fallback.hidden = true;
    const text = [...panel.querySelectorAll('[data-export-section]')]
      .filter(section => section.querySelector('input').checked)
      .map(section => `${section.querySelector('span').textContent}\n${section.querySelector('p').textContent}`).join('\n\n');
    if (!text) { status.textContent = 'بخشی را برای کپی انتخاب کنید.'; return; }
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = 'کپی شد.';
    } catch {
      fallback.hidden = false;
      const area = fallback.querySelector('textarea');
      area.value = text;
      area.focus();
      area.select();
      status.textContent = 'متن انتخاب‌شده را دستی کپی کنید.';
    }
  });
})();
