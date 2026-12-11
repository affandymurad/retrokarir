// Pemanggilan Gemini bersama (pencocokan & nasihat karir): bergantian antar
// model dengan retry saat model sibuk (503/429) atau menggantung.
import { GoogleGenerativeAI } from '@google/generative-ai';
import { withTimeout } from './pdfUtils.js';

export const GEMINI_MODELS = (process.env.GEMINI_MODELS || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite,gemini-3.5-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);

export function resolveApiKey(userApiKey) {
  // Key dari frontend (header X-Gemini-Key) diutamakan; env hanya cadangan.
  const apiKey = userApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'YOUR_GEMINI_API_KEY_HERE') {
    throw new Error('Gemini API Key belum diisi. Masukkan key Anda di form Retrokarir.');
  }
  return apiKey;
}

// Mengembalikan { data, modelName }; `parse(text)` mengubah jawaban teks menjadi data.
export async function generateJson(prompt, { apiKey, parse, maxOutputTokens = 4096, temperature = 0.1, tag = 'gemini', timeoutMessage } = {}) {
  const genAI = new GoogleGenerativeAI(apiKey);
  let lastErr;
  const started = Date.now();
  // Di Netlify ada batas ~26 detik; di server lokal waktu dilonggarkan.
  const onNetlify = !!(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
  const BUDGET_MS = Number(process.env.MATCHING_RETRY_BUDGET_MS || (onNetlify ? 15000 : 90000));
  const ATTEMPT_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || (onNetlify ? 25000 : 40000));
  const isOverloaded = e => /(503|429|500)|overloaded|high demand|experiencing/i.test(e?.message || '');
  const isRetryable = e => isOverloaded(e) || /terlalu lama/i.test(e?.message || '');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const MAX_ROUNDS = 4;

  outer:
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: { temperature, topP: 0.75, topK: 24, maxOutputTokens, responseMimeType: 'application/json' },
        });
        const result = await withTimeout(
          model.generateContent(prompt),
          ATTEMPT_TIMEOUT_MS,
          timeoutMessage || 'Proses membutuhkan waktu terlalu lama. Ulangi beberapa saat lagi.'
        );
        return { data: parse(result.response.text()), modelName };
      } catch (err) {
        console.warn(`[${tag}] Model ${modelName} putaran ${round} gagal: ${String(err.message).slice(0, 160)}`);
        lastErr = err;
        if (!isRetryable(err)) break outer;
        if (Date.now() - started > BUDGET_MS) break outer;
      }
    }
    await sleep(1500 * round);
  }
  if (isOverloaded(lastErr)) {
    const e = new Error('Server Gemini sedang sibuk (high demand) dan sudah dicoba beberapa kali. Tunggu sebentar lalu coba lagi.');
    e.code = 'AI_OVERLOADED';
    throw e;
  }
  throw lastErr;
}
