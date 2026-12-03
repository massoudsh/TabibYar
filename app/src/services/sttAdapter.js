// ایشو #2: ارزیابی و انتخاب سرویس STT فارسی — این ماژول یک contract پایدار تعریف می‌کند
// تا هر سرویسی که در docs/research/stt-vendor-comparison.md انتخاب شود، بدون تغییر بقیهٔ
// پایپ‌لاین جایگزین شود.

/** @typedef {{ transcribe: (audioUrlOrBuffer: string | Buffer) => Promise<string> }} STTProvider */

/** پیاده‌سازی موقت برای توسعه/تست بدون نیاز به اعتبار سرویس خارجی. */
class MockSTTProvider {
  async transcribe(audioUrlOrBuffer) {
    if (!audioUrlOrBuffer) {
      throw new Error('ورودی صوتی خالی است');
    }
    // در محیط واقعی جایگزین با فراخوانی سرویس STT فارسی انتخاب‌شده می‌شود.
    return '[MOCK-STT] رونوشت شبیه‌سازی‌شده — جایگزین با سرویس واقعی طبق docs/research/stt-vendor-comparison.md';
  }
}

/**
 * اسکلت آمادهٔ اتصال به سرویس واقعی (HTTP-based). قبل از فعال‌سازی باید
 * STT_API_URL و STT_API_KEY در .env تنظیم و طبق مستندات سرویس انتخاب‌شده تکمیل شود.
 */
class HttpSTTProvider {
  constructor({ apiUrl, apiKey }) {
    this.apiUrl = apiUrl;
    this.apiKey = apiKey;
  }

  async request(audio, contentType) {
    const res = await fetch(this.apiUrl, {
      method: 'POST',
      headers: { ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}), 'Content-Type': contentType },
      body: audio,
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`STT request failed (${res.status})`);
    return res.json();
  }

  async transcribe(audio) {
    const data = await this.request(audio, 'application/octet-stream');
    return data.text ?? data.transcript ?? '';
  }

  async transcribeEncounter(audio) {
    return encounterTranscript(await this.request(audio, 'audio/wav'));
  }
}

export function getSTTProvider() {
  const provider = process.env.STT_PROVIDER || 'mock';
  if (provider === 'mock') return new MockSTTProvider();
  if (provider === 'http') {
    return new HttpSTTProvider({
      apiUrl: process.env.STT_API_URL,
      apiKey: process.env.STT_API_KEY,
    });
  }
  throw new Error(`STT_PROVIDER ناشناخته: ${provider}`);
}


export function ambientEnabled(env = process.env) {
  return env.AMBIENT_CAPTURE_ENABLED === 'true' && env.STT_PROVIDER === 'http' && Boolean(env.STT_API_URL);
}

// The capture client sends a canonical mono, 16 kHz, 16-bit PCM WAV (max five minutes).
export function validateAmbientWav(wav) {
  return Buffer.isBuffer(wav) && wav.length > 44 && wav.length <= 44 + 300 * 32_000 &&
    wav.toString('ascii', 0, 4) === 'RIFF' && wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString('ascii', 8, 16) === 'WAVEfmt ' && wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16_000 &&
    wav.readUInt32LE(28) === 32_000 && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16 &&
    wav.toString('ascii', 36, 40) === 'data' && wav.readUInt32LE(40) === wav.length - 44 && wav.length % 2 === 0;
}

export function encounterTranscript(data) {
  let text;
  const segments = data?.segments;
  const hasSpeakers = Array.isArray(segments) && segments.length > 0 && segments.length <= 1000 &&
    segments.every(segment => typeof segment?.text === 'string' && segment.text.trim() && typeof segment.speaker === 'string' && segment.speaker.trim());
  if (hasSpeakers) {
    const speakers = new Map();
    text = segments.map(segment => {
      const speaker = segment.speaker.trim();
      if (!speakers.has(speaker)) speakers.set(speaker, speakers.size + 1);
      return `گوینده ${speakers.get(speaker)}: ${segment.text.trim().replace(/\s+/gu, ' ')}`;
    }).join('\n');
  } else {
    text = data?.text ?? data?.transcript;
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 24_000) throw new Error('Empty or oversized transcript');
  return { text: text.trim(), hasSpeakers };
}
