// Text to speech for the voice guide: GET /api/tts?lang=kn&text=...
// Uses Gemini's speech models (natural voices that speak Hindi, Kannada, Tamil, Telugu and Malayalam)
// and returns a WAV file. Responses are cached by Vercel's CDN for a year, so each sentence is
// generated once and then served for free.

const LANGS = {
  en: { name: 'Indian English', code: 'en-IN' },
  hi: { name: 'Hindi', code: 'hi-IN' },
  kn: { name: 'Kannada', code: 'kn-IN' },
  ta: { name: 'Tamil', code: 'ta-IN' },
  te: { name: 'Telugu', code: 'te-IN' },
  ml: { name: 'Malayalam', code: 'ml-IN' }
};
const MAX_CHARS = 400;
const VOICE = process.env.TTS_VOICE || 'Sulafat'; // "Warm" prebuilt voice
const API = 'https://generativelanguage.googleapis.com/v1beta';

function style(lang) {
  return `A warm, patient, friendly native ${LANGS[lang].name} speaker explaining voting to a neighbour who cannot read well. ` +
    'Natural and human, calm and clear, at a slightly slow pace, with short pauses between sentences.';
}

// Wrap raw 16-bit mono PCM in a WAV header.
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function toWav(b64, mime) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF') return buf;
  const m = /rate=(\d+)/i.exec(mime || '');
  return wav(buf, m ? Number(m[1]) : 24000);
}

function findAudio(obj) {
  // Walk the response for the first base64 audio part (field names differ between endpoints).
  const stack = [obj];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    const inline = o.inlineData || o.inline_data;
    if (inline && inline.data) return { data: inline.data, mime: inline.mimeType || inline.mime_type };
    if (typeof o.data === 'string' && o.data.length > 100 && /audio/i.test(o.mime_type || o.mimeType || o.type || '')) {
      return { data: o.data, mime: o.mime_type || o.mimeType };
    }
    for (const k in o) if (o[k] && typeof o[k] === 'object') stack.push(o[k]);
  }
  return null;
}

async function post(url, key, body, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${r.status} ${j && j.error ? j.error.message : ''}`.trim());
    const a = findAudio(j);
    if (!a) throw new Error('no audio in response');
    return toWav(a.data, a.mime);
  } finally { clearTimeout(t); }
}

// Newest model first (Interactions API, style given as metadata), then generateContent fallbacks.
const ATTEMPTS = [
  (key, text, lang) => post(`${API}/interactions`, key, {
    model: 'gemini-3.8-flash-tts',
    input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: style(lang) }] }] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: VOICE }] }
  }, 12000),
  (key, text, lang) => post(`${API}/models/gemini-3.1-flash-tts-preview:generateContent`, key, {
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { languageCode: LANGS[lang].code, voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } }
    }
  }, 10000),
  (key, text, lang) => post(`${API}/models/gemini-2.5-flash-preview-tts:generateContent`, key, {
    contents: [{ parts: [{ text: `${style(lang)} Say this:\n${text}` }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } }
    }
  }, 10000)
];

let preferred = 0;

export default async function handler(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
  // Only this site's own pages may use the voice (browsers mark cross-site requests).
  if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Forbidden' });

  const lang = String(req.query.lang || '');
  const text = String(req.query.text || '').replace(/\s+/g, ' ').trim();
  if (!LANGS[lang]) return res.status(400).json({ error: 'Unsupported language' });
  if (!text || text.length > MAX_CHARS) return res.status(400).json({ error: `Text must be 1-${MAX_CHARS} characters` });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ error: 'Voice service not configured' });

  const errors = [];
  // Start with whichever model worked last time on this instance.
  const order = ATTEMPTS.map((_, i) => (i + preferred) % ATTEMPTS.length);
  for (const i of order) {
    try {
      const audio = await ATTEMPTS[i](key, text, lang);
      preferred = i;
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'public, max-age=604800, s-maxage=31536000, immutable');
      return res.status(200).send(audio);
    } catch (e) {
      errors.push(e.message);
    }
  }
  console.error('TTS failed:', errors.join(' | '));
  res.setHeader('Cache-Control', 'no-store');
  return res.status(502).json({ error: 'Voice service unavailable' });
}
