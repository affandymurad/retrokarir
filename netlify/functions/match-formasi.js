import {
  parseMultipart, getHeader, parseJsonField,
  parsePdfQuietly, compactCvText, looksLikeCv,
} from '../../backend/src/pdfUtils.js';
import { getFormasiData } from '../../backend/src/formasiData.js';
import { computeAge, preselectCandidates, detectJenjang, detectJurusanTokens, detectFacts, pickResults } from '../../backend/src/matching.js';
import { scoreCandidatesWithGemini } from '../../backend/src/geminiMatching.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Gemini-Key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'X-Data-Policy': 'no-storage',
};

const MAX_PDF_PAGES = Number(process.env.MAX_PDF_PAGES_MATCHING || 6);
const PRESELECT_LIMIT = Number(process.env.MATCHING_PRESELECT_LIMIT || 5);
const MIN_SCORE = Number(process.env.MATCHING_MIN_SCORE || 40);
const RESULT_LIMIT = Number(process.env.MATCHING_RESULT_LIMIT || 5);

function normalizeProfile(raw) {
  const p = raw || {};
  if (!p.fullName || !p.birthDate || !p.domisili) {
    throw new Error('userData wajib memuat fullName, birthDate, dan domisili');
  }
  return {
    fullName: p.fullName,
    birthDate: p.birthDate,
    domisili: p.domisili,
    bersediaNasional: !!p.bersediaNasional,
    penyandangDisabilitas: !!p.penyandangDisabilitas,
    cumLaude: !!p.cumLaude,
    pernahMenikah: !!p.pernahMenikah,
    sertifikatBahasa: !!p.sertifikatBahasa,
    instansiDikecualikan: Array.isArray(p.instansiDikecualikan) ? p.instansiDikecualikan.filter(k => typeof k === 'string').slice(0, 100) : [],
  };
}

export const handler = async event => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  try {
    const contentType = getHeader(event.headers, 'content-type');
    if (!contentType.includes('multipart/form-data')) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Content type harus multipart/form-data' }) };
    }

    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    const boundary = boundaryMatch?.[1] || boundaryMatch?.[2]?.trim();
    if (!boundary) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Boundary tidak ditemukan' }) };
    }

    const bodyBuffer = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    const parts = parseMultipart(bodyBuffer, boundary);

    const pdfPart = parts.find(p => p.name === 'cv');
    const userDataPart = parts.find(p => p.name === 'userData');

    // Teks CV dari frontend (Experience & Education) diutamakan; PDF hanya sebagai cadangan.
    const clientText = (parts.find(p => p.name === 'cvText')?.value || '').trim();
    if (!userDataPart?.value) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'userData wajib diisi' }) };
    }
    let cvText;
    if (clientText) {
      cvText = compactCvText(clientText);
      if (!cvText || cvText.trim().length < 50) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Teks CV terlalu singkat. Pastikan bagian Experience/Education terbaca.', code: 'CV_TEXT_TOO_SHORT' }) };
      }
    } else {
      if (!pdfPart?.data) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'File PDF wajib diunggah' }) };
      }
      if (pdfPart.data.length > 10 * 1024 * 1024) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Ukuran file maksimum 10 MB' }) };
      }
      if (!userDataPart?.value) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'userData wajib diisi' }) };
      }
      if (pdfPart.data.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'File yang diunggah bukan PDF yang valid.', code: 'NOT_A_PDF' }),
        };
      }

      let pdfData;
      try {
        pdfData = await parsePdfQuietly(pdfPart.data);
      } catch (parseErr) {
        console.error('PDF parse error:', parseErr);
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'File PDF tidak dapat dibaca. Pastikan file tidak rusak dan bukan hasil scan/gambar tanpa teks.', code: 'PDF_UNREADABLE' }),
        };
      }

      if (pdfData.numpages > MAX_PDF_PAGES) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: `PDF CV maksimal ${MAX_PDF_PAGES} halaman agar analisis tidak timeout`, code: 'PDF_TOO_MANY_PAGES' }),
        };
      }

      cvText = compactCvText(pdfData.text);
      if (!cvText || cvText.trim().length < 50) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Teks dalam PDF tidak dapat dibaca atau terlalu singkat' }) };
      }
      if (!looksLikeCv(cvText)) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'File yang diunggah sepertinya bukan CV/Resume.', code: 'NOT_A_CV' }),
        };
      }
    }

    const profile = normalizeProfile(parseJsonField(userDataPart.value, 'userData'));
    const age = computeAge(profile.birthDate);

    const excluded = new Set(profile.instansiDikecualikan);
    const formasiList = (await getFormasiData()).filter(f => !excluded.has(f.instansi_kode));
    const candidates = preselectCandidates(
      formasiList,
      { age, domisili: profile.domisili, bersediaNasional: profile.bersediaNasional, cvText, disabilitas: profile.penyandangDisabilitas, cumLaude: profile.cumLaude, pernahMenikah: profile.pernahMenikah, sertifikatBahasa: profile.sertifikatBahasa },
      PRESELECT_LIMIT
    );

    if (candidates.length === 0) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ success: true, age, data: [], note: 'Tidak ada formasi yang memenuhi syarat usia pelamar di dataset saat ini.' }),
      };
    }

    const { data: scored, modelName } = await scoreCandidatesWithGemini(cvText, candidates, (getHeader(event.headers, 'x-gemini-key') || '').trim());

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: true, age, ...pickResults(scored, MIN_SCORE, RESULT_LIMIT, profile.cumLaude ? ['Cumlaude'] : []), model: modelName, batas: RESULT_LIMIT, jenjangTerdeteksi: detectJenjang(cvText), fakta: detectFacts(cvText, { domisili: profile.domisili, disabilitas: profile.penyandangDisabilitas, cumLaude: profile.cumLaude, pernahMenikah: profile.pernahMenikah, sertifikatBahasa: profile.sertifikatBahasa }), jurusanTerdeteksi: [...detectJurusanTokens(cvText)].slice(0, 12) }),
    };
  } catch (err) {
    console.error('match-formasi error:', err);
    const raw = err.message || 'Terjadi kesalahan server';
    const isTimeout = raw.toLowerCase().includes('timeout') || raw.toLowerCase().includes('terlalu lama');

    if (isTimeout) {
      return {
        statusCode: 504,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'Pencocokan terlalu lama diproses. Ulangi beberapa saat lagi.', code: 'AI_TIMEOUT' }),
      };
    }

    const clean = raw.split('\n')[0].trim().replace(/\s+/g, ' ');
    const friendly = clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: friendly }) };
  }
};
