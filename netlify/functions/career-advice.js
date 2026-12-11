import { parseMultipart, getHeader, parseJsonField, compactCvText } from '../../backend/src/pdfUtils.js';
import { generateCareerAdvice } from '../../backend/src/careerAdvice.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Gemini-Key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'X-Data-Policy': 'no-storage',
};

const json = (statusCode, body) => ({ statusCode, headers: CORS_HEADERS, body: JSON.stringify(body) });

export const handler = async event => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  try {
    const contentType = getHeader(event.headers, 'content-type');
    if (!contentType.includes('multipart/form-data')) return json(400, { error: 'Content type harus multipart/form-data' });
    const boundary = contentType.split('boundary=')[1]?.split(';')[0]?.trim();
    if (!boundary) return json(400, { error: 'Boundary tidak ditemukan' });

    const bodyBuffer = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    const parts = parseMultipart(bodyBuffer, boundary);
    const cvText = compactCvText((parts.find(p => p.name === 'cvText')?.value || '').trim());
    const userDataPart = parts.find(p => p.name === 'userData');
    if (!userDataPart?.value) return json(400, { error: 'userData wajib diisi' });
    if (!cvText || cvText.length < 50) return json(400, { error: 'Teks CV terlalu singkat.', code: 'CV_TEXT_TOO_SHORT' });

    const p = parseJsonField(userDataPart.value, 'userData') || {};
    if (!p.fullName || !p.birthDate || !p.domisili) return json(400, { error: 'userData wajib memuat fullName, birthDate, dan domisili' });

    const { data, modelName } = await generateCareerAdvice(cvText, { fullName: p.fullName, birthDate: p.birthDate, domisili: p.domisili }, (getHeader(event.headers, 'x-gemini-key') || '').trim());
    return json(200, { success: true, data, model: modelName });
  } catch (err) {
    console.error('career-advice error:', err);
    const raw = err.message || 'Terjadi kesalahan server';
    if (raw.toLowerCase().includes('terlalu lama')) return json(504, { error: 'Nasihat karir terlalu lama diproses. Ulangi beberapa saat lagi.', code: 'AI_TIMEOUT' });
    const clean = raw.split('\n')[0].trim().replace(/\s+/g, ' ');
    return json(500, { error: clean.length > 200 ? `${clean.slice(0, 200)}...` : clean });
  }
};
