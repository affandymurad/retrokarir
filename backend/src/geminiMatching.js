// Wiring pemanggilan Gemini untuk fitur matching CPNS — dipisah dari
// matching.js supaya logika murni (buildMatchingPrompt/parseMatchingResponse)
// tetap bisa diuji unit tanpa API key/jaringan.
import { buildMatchingPrompt, parseMatchingResponse } from './matching.js';
import { generateJson, resolveApiKey } from './geminiCall.js';

const MAX_OUTPUT_TOKENS = Number(process.env.MATCHING_MAX_OUTPUT_TOKENS || 4096);

// Satu panggilan Gemini gabungan menilai SELURUH kandidat sekaligus (bukan satu
// panggilan per kandidat) untuk menghindari timeout Netlify.
export async function scoreCandidatesWithGemini(cvText, candidates, userApiKey) {
  const apiKey = resolveApiKey(userApiKey);
  if (candidates.length === 0) return { data: [], modelName: null };
  const prompt = buildMatchingPrompt(cvText, candidates);
  return generateJson(prompt, {
    apiKey,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    temperature: 0.1,
    tag: 'matching',
    timeoutMessage: 'Pencocokan membutuhkan waktu terlalu lama. Coba kurangi jumlah kandidat atau ulangi beberapa saat lagi.',
    parse: text => parseMatchingResponse(text, candidates),
  });
}
