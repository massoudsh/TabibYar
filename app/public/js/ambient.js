(() => {
  const panel = document.getElementById('ambient-capture');
  if (!panel) return;
  const get = name => panel.querySelector(`[data-${name}]`);
  const consent = get('consent'), start = get('start'), stop = get('stop'), cancel = get('cancel'), status = get('status');
  const input = document.getElementById('raw-input');
  const form = input.form, patient = form.elements.patient_id;
  const csrf = form.elements._csrf.value;
  let active, transcriptPatient;

  function release(session) {
    clearTimeout(session.timer);
    clearTimeout(session.stopTimer);
    session.abort.abort();
    session.stream?.getTracks().forEach(track => track.stop());
    if (session.context) void session.context.close().catch(() => {});
    session.chunks = [];
  }

  function reset(message) {
    const session = active;
    active = null;
    if (session) release(session);
    patient.disabled = false;
    stop.disabled = cancel.disabled = true;
    form.querySelector('[type=submit]').disabled = false;
    consent.checked = false;
    consent.disabled = false;
    start.disabled = true;
    status.textContent = message;
  }

  function wav(session) {
    const count = session.count;
    const buffer = new ArrayBuffer(44 + count * 2);
    const view = new DataView(buffer);
    const ascii = (offset, value) => [...value].forEach((letter, index) => view.setUint8(offset + index, letter.charCodeAt(0)));
    ascii(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); ascii(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, count * 2, true);
    let index = 44;
    for (const chunk of session.chunks) for (const sample of chunk) {
      view.setInt16(index, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true);
      index += 2;
    }
    return buffer;
  }

  async function transcribe(session) {
    session.stream.getTracks().forEach(track => track.stop());
    void session.context.close().catch(() => {});
    clearTimeout(session.stopTimer);
    status.textContent = 'در حال رونویسی صدا…';
    try {
      if (!session.count) throw new Error('صدایی ضبط نشد.');
      const response = await fetch(`/visits/ambient/${encodeURIComponent(session.patientId)}`, {
        method: 'POST', signal: session.abort.signal, headers: { 'Content-Type': 'audio/wav', Accept: 'application/json',
          'X-CSRF-Token': csrf, 'X-Recording-Consent': 'yes' }, body: wav(session),
      });
      const result = await response.json();
      if (session !== active) return;
      if (!response.ok) throw new Error(result.error || 'رونویسی انجام نشد.');
      const combined = [input.value.trim(), result.text].filter(Boolean).join('\n\n');
      if (combined.length > input.maxLength) throw new Error('متن و رونوشت از حد مجاز طولانی‌ترند.');
      input.value = combined;
      transcriptPatient = session.patientId;
      reset(result.hasSpeakers ? 'رونوشت افزوده شد؛ هویت گوینده‌ها و جزئیات را بررسی کنید.' : 'رونوشت افزوده شد؛ در صورت نیاز نقش گوینده‌ها را دستی مشخص کنید.');
      input.focus();
    } catch (error) {
      if (session === active) reset(error.message || 'رونویسی انجام نشد.');
    }
  }

  function requestStop() {
    if (!active?.node || stop.disabled) return;
    const session = active;
    stop.disabled = true;
    clearTimeout(session.timer);
    session.node.port.postMessage('finish');
    session.stopTimer = setTimeout(() => { if (session === active) reset('دریافت صدا کامل نشد.'); }, 3000);
  }

  consent.addEventListener('change', () => { start.disabled = !consent.checked || Boolean(active); });
  patient.addEventListener('change', () => {
    if (transcriptPatient && patient.value !== transcriptPatient) {
      if (!window.confirm('با تغییر بیمار، متن فعلی پاک می‌شود. ادامه می‌دهید؟')) patient.value = transcriptPatient;
      else { input.value = ''; transcriptPatient = null; }
    }
    consent.checked = false;
    start.disabled = true;
  });
  start.addEventListener('click', async () => {
    if (!consent.checked || active) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
      reset('ضبط به مرورگر سازگار و اتصال امن نیاز دارد. متن را دستی وارد کنید.');
      return;
    }
    const session = active = { patientId: patient.value, chunks: [], count: 0, abort: new AbortController() };
    start.disabled = consent.disabled = patient.disabled = form.querySelector('[type=submit]').disabled = true;
    cancel.disabled = false;
    status.textContent = 'در انتظار دسترسی به میکروفون…';
    try {
      session.context = new AudioContext({ sampleRate: 16000 });
      const resume = session.context.resume().then(() => true, () => false);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (session !== active) { stream.getTracks().forEach(track => track.stop()); return; }
      session.stream = stream;
      for (const track of stream.getTracks()) track.addEventListener('ended', () => {
        if (session === active && !stop.disabled) reset('میکروفون قطع شد.');
      });
      if (!(await resume) || session !== active) throw new Error();
      if (session.context.sampleRate !== 16000) throw new Error();
      await session.context.audioWorklet.addModule('/js/capture-processor.js');
      if (session !== active) return;
      session.node = new AudioWorkletNode(session.context, 'encounter-capture');
      session.node.port.onmessage = ({ data }) => {
        if (session !== active) return;
        if (data === 'finished') return void transcribe(session);
        const chunk = data.subarray(0, 300 * 16000 - session.count);
        if (chunk.length) { session.chunks.push(chunk); session.count += chunk.length; }
        if (session.count >= 300 * 16000) requestStop();
      };
      session.context.createMediaStreamSource(stream).connect(session.node);
      session.node.connect(session.context.destination); // Worklet outputs silence; no mic playback.
      stop.disabled = false;
      session.timer = setTimeout(requestStop, 300_000);
      status.textContent = 'در حال ضبط — حداکثر پنج دقیقه';
    } catch {
      if (session === active) reset('دسترسی به میکروفون ممکن نشد. متن را دستی وارد کنید.');
    }
  });
  stop.addEventListener('click', requestStop);
  cancel.addEventListener('click', () => reset('ضبط یا انتظار برای رونوشت لغو شد.'));
  window.addEventListener('pagehide', () => { if (active) reset('ضبط متوقف شد.'); });
  form.addEventListener('submit', event => { if (active) event.preventDefault(); });
})();
