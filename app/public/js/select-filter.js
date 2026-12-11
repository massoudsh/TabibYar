// Progressive enhancement: a search box that narrows a native <select> without
// replacing it, so the OS picker, keyboard support and form submission stay intact.
(() => {
  const DIGITS = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };
  const normalize = value => value
    .replace(/[۰-۹]/g, digit => DIGITS[digit])
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[‌\s]+/g, ' ')
    .trim()
    .toLowerCase();

  for (const input of document.querySelectorAll('[data-filter-target]')) {
    const select = document.getElementById(input.dataset.filterTarget);
    if (!select) continue;
    const status = document.getElementById(input.dataset.filterStatus);
    const options = [...select.options];
    const emptyHint = status?.textContent.trim();

    function apply() {
      const query = normalize(input.value);
      let visible = 0;
      for (const option of options) {
        const match = !query || normalize(option.textContent).includes(query);
        option.hidden = !match;
        if (match) visible += 1;
      }
      if (query && visible === 1) {
        const only = options.find(option => !option.hidden);
        if (select.value !== only.value) {
          select.value = only.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      if (status) {
        status.dataset.empty = String(Boolean(query) && visible === 0);
        status.textContent = !query ? (emptyHint || '')
          : visible ? `${visible} بیمار پیدا شد` : 'بیماری با این نام پیدا نشد؛ املای نام را بررسی کنید.';
      }
    }

    input.addEventListener('input', apply);
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape' && input.value) {
        input.value = '';
        apply();
        event.preventDefault();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        select.focus();
      }
    });
    // If the select is changed natively, clear a filter that would hide the choice.
    select.addEventListener('change', () => {
      const chosen = select.selectedOptions[0];
      if (chosen?.hidden) {
        input.value = '';
        apply();
      }
    });
  }
})();
