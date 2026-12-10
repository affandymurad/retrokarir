// Wiring pemanggilan Gemini untuk fitur matching CPNS — dipisah dari
// matching.js supaya logika murni (buildMatchingPrompt/parseMatchingResponse)
// tetap bisa diuji unit tanpa API key/jaringan.
import { GoogleGenerativeAI } from '@google/generative-ai';
import { buildMatchingPrompt, parseMatchingResponse } from './matching.js';
import { withTimeout } from './pdfUtils.js';

const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 25000);
const MAX_OUTPUT_TOKENS = Number(process.env.MATCHING_MAX_OUTPUT_TOKENS || 4096);
const GEMINI_MODELS = (process.env.GEMINI_MODELS || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite,gemini-3.5-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);

// Mencoba model satu per satu: kalau yang pertama gagal/overload/JSON rusak,
// lanjut ke model berikutnya. Satu panggilan Gemini gabungan menilai SELURUH
// kandidat sekaligus (bukan satu panggilan per kandidat), sesuai arsitektur
// yang disepakati untuk menghindari timeout Netlify dari banyak panggilan berurutan.
export async function scoreCandidatesWithGemini(cvText, candidates, userApiKey) {
  // Key dari frontend (header X-Gemini-Key) diutamakan; env hanya cadangan.
  const apiKey = userApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'YOUR_GEMINI_API_KEY_HERE') {
    throw new Error('Gemini API Key belum diisi. Masukkan key Anda di form Retrokarir.');
  }
  if (candidates.length === 0) return { data: [], modelName: null };

  const prompt = buildMatchingPrompt(cvText, candidates);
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

  // Bergantian antar model (3.1 -> 3.5 -> 3.1 -> ...) supaya tidak menunggu
  // satu model yang sedang penuh.
  outer:
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            temperature: 0.1,
            topP: 0.75,
            topK: 24,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            responseMimeType: 'application/json',
          },
        });
        const result = await withTimeout(
          model.generateContent(prompt),
          ATTEMPT_TIMEOUT_MS,
          'Pencocokan membutuhkan waktu terlalu lama. Coba kurangi jumlah kandidat atau ulangi beberapa saat lagi.'
        );
        return { data: parseMatchingResponse(result.response.text(), candidates), modelName };
      } catch (err) {
        console.warn(`[matching] Model ${modelName} putaran ${round} gagal: ${err.message.slice(0, 160)}`);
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
