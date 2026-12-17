import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { looksLikeCv as looksLikeCvShared, compactCvText as compactCvTextShared, parsePdfQuietly as parsePdfQuietlyShared } from './pdfUtils.js';
import { getFormasiData } from './formasiData.js';
import { computeAge, preselectCandidates, detectJenjang, detectJurusanTokens, detectFacts, pickResults } from './matching.js';
import { scoreCandidatesWithGemini } from './geminiMatching.js';
import { generateCareerAdvice } from './careerAdvice.js';

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Hanya file PDF yang diizinkan'));
  },
});

function repairJson(raw) {
  let s = raw;

  // 1. Remove control characters that break JSON parsers (except \t \n \r)
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // 2. Replace curly/smart quotes with straight quotes
  s = s.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");

  // 3. Remove trailing commas before } or ]  (Gemini produces these frequently)
  s = s.replace(/,\s*([}\]])/g, '$1');

  // 4. If the JSON is truncated (Gemini hit token limit mid-output),
  //    close all open structures so JSON.parse has a chance.
  try {
    JSON.parse(s);
    return s; // already valid
  } catch {
    // Count unclosed braces/brackets and close them
    const opens = [];
    let inString = false;
    let escape = false;

    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (escape) { escape = false; continue; }
      if (ch === '\\' && inString) { escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') opens.push('}');
      else if (ch === '[') opens.push(']');
      else if (ch === '}' || ch === ']') opens.pop();
    }

    // If we ended mid-string, close the string first
    if (inString) s += '"';

    // Remove trailing comma before we close
    s = s.replace(/,\s*$/, '');

    // Close all open structures in reverse
    s += opens.reverse().join('');

    return s;
  }
}

// Cari objek JSON teratas dimulai dari brace pertama, dengan menghitung
// kedalaman { } sambil menghormati string/escape. Ini menghindari bug
// lastIndexOf('}') yang salah ambil brace dari teks tambahan yang kadang
// disisipkan Gemini setelah objek JSON valid selesai.
function extractJsonObject(text, firstBrace) {
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = firstBrace; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(firstBrace, i + 1);
    }
  }

  // Tidak ketemu penutup — kemungkinan output terpotong (token limit).
  // Kembalikan sampai akhir teks agar repairJson bisa menutup strukturnya.
  return text.slice(firstBrace);
}

function cleanJsonResponse(text) {
  const cleaned = String(text || '')
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();

  const firstBrace = cleaned.indexOf('{');

  if (firstBrace === -1) {
    throw new Error('Respons AI bukan JSON yang valid');
  }

  const candidate = extractJsonObject(cleaned, firstBrace);

  // First try: parse as-is
  try {
    return JSON.parse(candidate);
  } catch (firstErr) {
    // Second try: repair then parse
    try {
      const repaired = repairJson(candidate);
      const parsed = JSON.parse(repaired);
      console.warn('[cleanJsonResponse] Used repairJson. Original error:', firstErr.message);
      return parsed;
    } catch (secondErr) {
      // Log first 500 chars of the raw response to help diagnose future issues
      console.error('[cleanJsonResponse] Parse failed. Raw snippet:', candidate.slice(0, 500));
      throw new Error(`Respons AI bukan JSON yang valid: ${firstErr.message}`);
    }
  }
}

function parseJsonField(value, fieldName) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${fieldName} harus berupa JSON valid`);
  }
}

function normalizeArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function normalizeUserData(rawUserData) {
  const userData = rawUserData || {};

  return {
    ...userData,
    fullName: userData.fullName || 'Pengguna',
    birthDate: userData.birthDate || new Date().toISOString(),
    workTypes: normalizeArray(userData.workTypes),
    dreamLocations: normalizeArray(userData.dreamLocations),
    outputLang: userData.outputLang || 'id',
  };
}

// Gemini kadang menghasilkan nilai per-lokasi sebagai nested object
// { "rentangGaji": "...", "posisiAcuan": "..." } alih-alih string.
// Fungsi ini meratakan SEMUA bentuk nilai menjadi string agar aman di-render React.
function normalizeMarketValue(marketValue) {
  if (!marketValue || typeof marketValue !== 'object') return { catatan: '' };

  const normalized = {};

  for (const [key, val] of Object.entries(marketValue)) {
    if (key === 'catatan') {
      normalized.catatan = typeof val === 'string' ? val : '';
    } else if (typeof val === 'string') {
      normalized[key] = val;
    } else if (typeof val === 'number') {
      normalized[key] = String(val);
    } else if (Array.isArray(val)) {
      // Array of strings — join them
      normalized[key] = val
        .filter(v => v != null)
        .map(v => (typeof v === 'string' ? v : safeStringValue(v)))
        .join(' ');
    } else if (typeof val === 'object' && val !== null) {
      // Nested object — flatten all known fields in priority order
      const parts = [];
      const knownKeys = [
        'baseline', 'baselineRealistis', 'rentangGaji', 'gaji',
        'upperMarket', 'upper', 'upperMarketNote',
        'posisiAcuan', 'level', 'levelRole',
        'catatan', 'konteks', 'note', 'keterangan',
        'syaratNaik', 'kondisi',
      ];

      // First, try known keys in order
      for (const k of knownKeys) {
        if (val[k] && typeof val[k] === 'string' && val[k].trim()) {
          parts.push(val[k].trim());
        }
      }

      // Then, collect any remaining string values not yet included
      if (parts.length === 0) {
        for (const v of Object.values(val)) {
          if (typeof v === 'string' && v.trim()) {
            parts.push(v.trim());
          }
        }
      }

      normalized[key] = parts.join(' ') || JSON.stringify(val);
    }
  }

  if (!normalized.catatan) normalized.catatan = '';
  return normalized;
}

function safeStringValue(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    return Object.values(v)
      .filter(x => typeof x === 'string')
      .join(' ');
  }
  return String(v);
}


const MAX_PDF_PAGES = Number(process.env.MAX_PDF_PAGES || 3);
const MAX_CV_CHARS = Number(process.env.MAX_CV_CHARS || 14000);
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 30000);
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS || 7200);

function compactCvText(text = '') {
  const clean = String(text || '')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (clean.length <= MAX_CV_CHARS) return clean;

  const headSize = Math.floor(MAX_CV_CHARS * 0.72);
  const tailSize = Math.floor(MAX_CV_CHARS * 0.28);
  const head = clean.slice(0, headSize).trim();
  const tail = clean.slice(-tailSize).trim();

  return `${head}\n\n[...CV DIPERSINGKAT OTOMATIS UNTUK MENCEGAH TIMEOUT NETLIFY...]\n\n${tail}`;
}

function withTimeout(promise, ms = AI_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Analisis membutuhkan waktu terlalu lama. Coba gunakan PDF CV maksimal 3 halaman atau ulangi beberapa saat lagi.'));
    }, ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Jangkar ekonomi per lokasi (diperbarui manual berkala) ─────
// Nama variabel masih "SALARY_BENCHMARKS" untuk histori. Field marketValue di
// prompt SUDAH TIDAK menampilkan rentang gaji atau indeks/peringkat numerik apa
// pun ke pengguna (dihapus karena tidak ada legend penjelasnya di UI) — data di
// bawah ini sekarang dipakai HANYA sebagai referensi kualitatif untuk fakta
// Cost of Living dan Pajak (lihat ATURAN MARKET VALUE / PROFIL KOTA di
// buildPrompt), bukan untuk dicetak ulang sebagai angka.
// Kota baru cukup ditambahkan di tabel ini tanpa menyentuh teks prompt.
// PENTING: satu entri = satu mata uang lokal. Jangan gabung kota lintas
// negara dengan mata uang berbeda ke satu guidance USD — itu penyebab bug
// "semua kota dikutip USD" (mis. Stockholm/Singapura ikut USD padahal
// seharusnya SEK/SGD). Tiap guidance eksplisit menyebut kode mata uang yang
// WAJIB dipakai; model dilarang menerjemahkannya balik ke USD.
const SALARY_BENCHMARKS = [
  {
    aliases: ['jakarta', 'jabodetabek', 'jakarta selatan', 'jakarta pusat', 'tangerang', 'bekasi', 'depok', 'indonesia'],
    guidance: 'Gunakan IDR (Rp). Jangkar ekonomi 2026 (Sakernas/BPS): rata-rata upah Jakarta Rp 5,23 jt/bln (tertinggi nasional), rata-rata nasional Rp 3,29 jt/bln, UMP Jakarta 2026 Rp 5,73 jt (floor legal). Fresh grad product/tech Rp 6-10 juta/bln; L3 product Rp 18-30 juta/bln; L4/L5 kuat maks Rp 50 juta/bln; non-product/internal IT L3 maks Rp 20 juta/bln. Non-teknologi: junior Rp 5-8 juta, mid Rp 8-15 juta, senior Rp 15-25 juta/bln (manajerial boleh lebih tinggi jika ada bukti kuat di CV). Sektor Keuangan & Asuransi atau Informasi & Telekomunikasi: naikkan 30-60% di atas median role setara (anchor sektor tertinggi BPS: Rp 5,05-5,37 juta).',
  },
  {
    aliases: ['bandung', 'surabaya', 'yogyakarta', 'jogja', 'semarang', 'medan', 'makassar', 'denpasar', 'bali', 'malang', 'solo', 'surakarta', 'batam', 'balikpapan', 'palembang', 'pekanbaru'],
    guidance: 'Gunakan IDR (Rp). Kota Indonesia di luar Jakarta: pakai 60-85% dari angka Jakarta yang setara, dan tidak di bawah UMP/UMK kota tersebut (mis. UMK Kota Bekasi Rp 5,99 juta adalah salah satu UMK tertinggi nasional — pakai sebagai floor untuk kota penyangga Jabodetabek). Rata-rata upah terendah nasional ada di Jawa Tengah (Rp 2,46 jt) — untuk kota di provinsi berupah rendah, pakai sisi bawah rentang 60-85%.',
  },
  {
    aliases: ['san francisco', 'new york', 'seattle', 'boston', 'amerika serikat', 'amerika', 'usa'],
    guidance: 'Gunakan USD. Jangkar rata-rata upah nasional AS 2026 (semua profesi): $6.228/bln. Onsite L3 USD 7K-11K/bln; remote dari Indonesia L3 maks USD 5K/bln.',
  },
  {
    aliases: ['london', 'inggris', 'united kingdom', 'uk'],
    guidance: 'Gunakan GBP (bukan USD). Jangkar rata-rata upah Inggris 2026 (semua profesi): £3.253/bln. Onsite L3 GBP 5.5K-8.5K/bln; remote dari Indonesia L3 maks GBP 4K/bln.',
  },
  {
    aliases: ['zurich', 'swiss', 'switzerland'],
    guidance: 'Gunakan CHF (bukan USD). Jangkar rata-rata upah Swiss 2026 (semua profesi, tertinggi Eropa): CHF 7.800/bln — sebut catatan pajak progresif cukup tinggi. Onsite L3 CHF 6K-9.5K/bln.',
  },
  {
    aliases: ['amsterdam', 'dublin', 'berlin', 'munich', 'jerman', 'belanda', 'germany', 'netherlands'],
    guidance: 'Gunakan EUR (bukan USD). Tier 1 Eropa berupah tinggi. Jangkar rata-rata upah 2026 (semua profesi): Jerman €4.784/bln, Belanda €3.900/bln. Onsite L3 EUR 6K-9.5K/bln.',
  },
  {
    aliases: ['lisbon', 'portugal', 'barcelona', 'madrid', 'spanyol', 'spain', 'paris', 'prancis', 'france', 'italia', 'italy', 'roma', 'rome', 'milan'],
    guidance: 'Gunakan EUR (bukan USD). Tier 2 Eropa (Mediterania/Eropa Tengah): rentang median rata-rata upah €1.800-3.500/bln (semua profesi). Onsite L3 EUR 3K-5K/bln.',
  },
  {
    aliases: ['sydney', 'melbourne', 'australia'],
    guidance: 'Gunakan AUD (bukan USD). Jangkar rata-rata upah Australia 2026 (semua profesi): A$7.833/bln. Onsite L3 AUD 10K-16K/bln.',
  },
  {
    aliases: ['auckland', 'wellington', 'new zealand', 'selandia baru'],
    guidance: 'Gunakan NZD (bukan USD). Jangkar rata-rata upah Selandia Baru 2026 (semua profesi): NZ$5.667/bln. Belum ada kurasi kota spesifik: onsite L3 estimasi konservatif NZD 8K-12K/bln, sebut sebagai estimasi indikatif.',
  },
  {
    aliases: ['toronto', 'kanada', 'canada'],
    guidance: 'Gunakan CAD (bukan USD). Jangkar rata-rata upah Kanada 2026 (semua profesi): C$5.708/bln. Onsite L3 CAD 9.5K-15K/bln.',
  },
  {
    aliases: ['mexico', 'meksiko', 'mexico city'],
    guidance: 'Gunakan MXN. Belum ada kurs MXN terkurasi — sebut nominal lokal apa adanya dan padanan USD sebagai referensi, tanpa konversi Rupiah pasti. Jangkar rata-rata upah Meksiko 2026 (semua profesi): ~USD 941/bln. Onsite L3 estimasi konservatif setara USD 1.8K-3K/bln karena biaya hidup jauh di bawah AS.',
  },
  {
    aliases: ['singapura', 'singapore'],
    guidance: 'Gunakan SGD (bukan USD). Jangkar rata-rata upah Singapura 2026 (semua profesi): S$5.800/bln (~USD 4.473). Onsite L3 SGD 6K-13K/bln; L4/L5 kuat maks SGD 15K/bln. Remote dari Indonesia ke hub Asia (termasuk Singapura): maks USD 4K/bln.',
  },
  {
    aliases: ['hong kong', 'hongkong'],
    guidance: 'Gunakan HKD (bukan USD). Jangkar rata-rata upah Hong Kong 2026 (semua profesi): ~USD 2.613/bln. Onsite L3 HKD 31K-50K/bln; L4/L5 kuat maks HKD 70K/bln.',
  },
  {
    aliases: ['tokyo', 'osaka', 'jepang', 'japan'],
    guidance: 'Gunakan JPY (bukan USD). Nominal besar karena nilai per-unit JPY kecil: L3 JPY 610.000-990.000/bln; L4/L5 kuat maks JPY 1.400.000/bln.',
  },
  {
    aliases: ['seoul', 'korea', 'korea selatan', 'south korea'],
    guidance: 'Gunakan KRW (bukan USD). Nominal besar karena nilai per-unit KRW kecil: L3 KRW 5.300.000-8.700.000/bln; L4/L5 kuat maks KRW 12.000.000/bln.',
  },
  {
    aliases: ['stockholm', 'sweden', 'swedia'],
    guidance: 'Gunakan SEK (bukan EUR — Swedia bukan anggota zona Euro — dan bukan USD). L3 SEK 43.000-69.000/bln; L4/L5 kuat maks SEK 95.000/bln.',
  },
  {
    aliases: ['dubai', 'abu dhabi', 'uae', 'uni emirat arab'],
    guidance: 'Gunakan AED (bukan USD). L3 AED 11K-18K/bln; L4/L5 maks AED 24K/bln. Sebut bahwa gaji umumnya bebas pajak penghasilan.',
  },
  {
    aliases: ['doha', 'qatar'],
    guidance: 'Gunakan QAR (bukan USD). L3 QAR 11K-18K/bln; L4/L5 maks QAR 24K/bln. Sebut bahwa gaji umumnya bebas pajak penghasilan.',
  },
  {
    aliases: ['riyadh', 'jeddah', 'arab saudi', 'saudi'],
    guidance: 'Gunakan SAR (bukan USD). L3 SAR 11K-18K/bln; L4/L5 maks SAR 24K/bln. Sebut bahwa gaji umumnya bebas pajak penghasilan.',
  },
  {
    aliases: ['kuwait'],
    guidance: 'Gunakan KWD (bukan USD). Nominal kecil karena nilai per-unit KWD tinggi: L3 KWD 900-1.500/bln; L4/L5 maks KWD 2.000/bln. Sebut bahwa gaji umumnya bebas pajak penghasilan.',
  },
  {
    aliases: ['kuala lumpur', 'malaysia', 'penang'],
    guidance: 'Gunakan MYR (bukan USD). Jangkar rata-rata upah Malaysia 2026 (semua profesi): RM4.000/bln (~USD 977). Onsite L3 MYR 6.000-10.000/bln; L4/L5 kuat maks MYR 15.000/bln.',
  },
  {
    aliases: ['bangkok', 'thailand'],
    guidance: 'Gunakan THB (bukan USD). Jangkar rata-rata upah Thailand 2026 (semua profesi): ~USD 470/bln. Onsite L3 THB 60.000-100.000/bln; L4/L5 maks THB 150.000/bln.',
  },
  {
    aliases: ['manila', 'filipina', 'philippines'],
    guidance: 'Gunakan PHP (bukan USD). L3 PHP 80.000-140.000/bln; L4/L5 maks PHP 200.000/bln.',
  },
  {
    aliases: ['ho chi minh', 'hanoi', 'vietnam'],
    guidance: 'Gunakan VND (bukan USD). Jangkar rata-rata upah Vietnam 2026 (semua profesi): ~USD 315/bln. Nominal besar karena nilai per-unit VND kecil: L3 VND 25.000.000-45.000.000/bln; L4/L5 maks VND 65.000.000/bln.',
  },
  {
    aliases: ['warsaw', 'polandia', 'poland', 'romania', 'rumania', 'bucharest', 'bukares'],
    guidance: 'Gunakan PLN untuk Polandia atau RON untuk Rumania (keduanya bukan anggota zona Euro — jangan pakai EUR atau USD). Eropa Timur: rentang median rata-rata upah setara USD 1.500-2.300/bln (semua profesi). Tech Polandia: L3 PLN 9.000-15.000/bln; L4/L5 maks PLN 22.000/bln. Tech Rumania: estimasi konservatif RON 8.000-13.000/bln, sebut sebagai estimasi indikatif.',
  },
  {
    aliases: ['india', 'bangalore', 'bengaluru', 'mumbai', 'delhi'],
    guidance: 'Gunakan INR (bukan USD). Belum ada kurasi kota spesifik — perkirakan konservatif memakai biaya hidup relatif terhadap hub tech Asia lain (mis. Kuala Lumpur/Bangkok), sebutkan eksplisit bahwa ini estimasi indikatif, bukan hasil kurasi.',
  },
  {
    aliases: ['china', 'shanghai', 'beijing', 'shenzhen', 'guangzhou'],
    guidance: 'Gunakan CNY (bukan USD). Belum ada kurasi kota spesifik — perkirakan konservatif memakai biaya hidup relatif terhadap Hong Kong/Singapura sebagai acuan atas, sebutkan eksplisit bahwa ini estimasi indikatif, bukan hasil kurasi.',
  },
  {
    aliases: ['brazil', 'brasil', 'sao paulo', 'argentina', 'buenos aires', 'chile', 'santiago'],
    guidance: 'Gunakan mata uang lokal (BRL, ARS, CLP — bukan USD, boleh sebut padanan USD sebagai referensi). Jangkar rata-rata upah 2026 (semua profesi): Chile ~USD 817/bln, Brazil ~USD 617/bln. Untuk Argentina, ARS sangat volatil/inflasi tinggi — jangan pakai kurs tetap, sebut nominal lokal apa adanya tanpa konversi Rupiah pasti. Role teknis/profesional biasanya 3-6x rata-rata nasional — pakai jangkar ini sebagai batas bawah realistis.',
  },
  {
    aliases: ['south africa', 'afrika selatan', 'johannesburg', 'cape town', 'morocco', 'maroko', 'nigeria', 'lagos', 'egypt', 'mesir', 'cairo'],
    guidance: 'Gunakan mata uang lokal (ZAR, MAD, NGN, EGP — bukan USD, boleh sebut padanan USD sebagai referensi). Jangkar rata-rata upah 2026 (semua profesi): Afrika Selatan R26.500/bln (~USD 1.613), Maroko ~USD 613/bln. Untuk Nigeria, NGN sangat volatil/inflasi tinggi — jangan pakai kurs tetap, sebut nominal lokal apa adanya tanpa konversi Rupiah pasti. Role teknis/profesional biasanya di atas jangkar ini — pakai sebagai batas bawah realistis.',
  },
];

const SALARY_FALLBACK =
  'tidak ada patokan kurasi untuk lokasi ini: gunakan mata uang resmi negara kota tersebut (JANGAN default ke USD kecuali kotanya benar-benar di Amerika Serikat), perkirakan nilainya secara konservatif dari biaya hidup relatif terhadap kota acuan yang paling mirip secara ekonomi; untuk kota Indonesia jangan di bawah UMP setempat.';

function salaryGuidanceFor(dreamLocations) {
  const locations = (Array.isArray(dreamLocations) ? dreamLocations : [dreamLocations])
    .map(loc => String(loc || '').trim())
    .filter(Boolean);

  if (locations.length === 0) {
    return `- Lokasi target tidak disebut: gunakan patokan Jakarta — ${SALARY_BENCHMARKS[0].guidance}`;
  }

  return locations
    .map(loc => {
      const norm = loc.toLowerCase();
      const entry = SALARY_BENCHMARKS.find(b =>
        // Alias pendek (<4 huruf, mis. "usa") hanya cocok jika sama persis,
        // untuk mencegah salah tangkap substring (mis. "kl" di "Klaten").
        b.aliases.some(a => norm === a || (a.length >= 4 && norm.includes(a)))
      );
      return `- ${loc}: ${entry ? entry.guidance : SALARY_FALLBACK}`;
    })
    .join('\n');
}

// ── SHARED buildPrompt ────────────────────────────────────────
function buildPrompt(cvText, userData) {
  const { fullName, birthDate, workTypes, dreamLocations, outputLang = 'id' } = userData;
  const birth = new Date(birthDate);
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const md = today.getMonth() - birth.getMonth();
  if (md < 0 || (md === 0 && today.getDate() < birth.getDate())) age--;

  const workTypesStr = Array.isArray(workTypes) ? workTypes.join(', ') : workTypes || '-';
  const locationsStr = Array.isArray(dreamLocations) ? dreamLocations.join(', ') : dreamLocations || '-';

  const level = age <= 26
    ? 'Fresh Graduate / Early Career'
    : age <= 32
      ? 'Mid-level Professional'
      : 'Senior Professional';

  const scoreGuide = age <= 26
    ? 'Fresh grad: 40–65. >65 hanya jika bukti kerja nyata sangat kuat.'
    : age <= 32
      ? 'Mid-level: 55–75. >75 hanya jika ada bukti leadership, dampak bisnis, atau pengalaman global.'
      : 'Senior: 65–85. Jangan >85. Skor 80–85 hanya untuk bukti sangat kuat.';

  const langInstruction = outputLang === 'en'
    ? 'Write ALL JSON values in English. Keep field keys unchanged.'
    : 'Tulis SEMUA nilai JSON dalam Bahasa Indonesia formal, natural, dan mudah dipahami. Field keys jangan diubah.';

  const salaryGuidance = salaryGuidanceFor(dreamLocations);
  const compactCv = compactCvText(cvText);

  return `Anda adalah Retrokarir: mentor karier senior sekaligus reviewer CV untuk job seeker umum di Indonesia.

DATA PENGGUNA
Nama: ${fullName}
Usia: ${age} tahun (${level})
Tipe kerja target: ${workTypesStr}
Lokasi target: ${locationsStr}

CV
${compactCv}

BAHASA
${langInstruction}
Gunakan kalimat pendek dan kata sehari-hari. Istilah teknis/singkatan yang asing bagi orang awam diberi penjelasan singkat dalam kurung saat pertama muncul (kecuali di kataKunciJobSeeker).

ATURAN WAJIB
1. Output HANYA satu objek JSON valid sesuai skema di bawah. Tanpa markdown dan tanpa teks lain. Semua field wajib terisi, key jangan diubah.
2. Jangan mengarang fakta yang tidak ada di CV. Sertifikasi = sinyal kompetensi, bukan bukti kerja nyata.
3. Jika CV tidak memuat angka (jumlah user, revenue, ukuran tim, efisiensi), jangan menulis angka pasti, termasuk di contohKalimat. Pakai placeholder [X%], [N pengguna], [N karyawan], atau [Rp X juta].
4. Pengalaman informal, freelance, UMKM, proyek, dan komunitas adalah bukti kompetensi yang sah.
5. Hindari hiperbola. Dilarang memakai: "talenta langka", "kelas dunia", "panggung dunia", "sangat aman dari otomasi", "tech-giant", "jaminan", "sudah pasti", "professional student".
6. Rekomendasi harus realistis untuk 6-12 bulan dan sesuai konteks lokal lokasi target (jangan Jakarta-sentris). Tulis nama kota/negara dengan ejaan bahasa Inggris baku (mis. "San Francisco").
7. Jika bahasa Inggris relevan untuk target role, sarankan bertahap: TOEFL ITP 550+ atau IELTS 6.5, lalu IELTS 7.0 untuk pasar global.

SKOR
Semua skor integer 0-100, kelipatan 5. ${scoreGuide}

ISI FIELD (patuhi batas panjang)
- profilRingkas.bidangKarier: maks 6 kata.
- ringkasanAwam: tiap sub-field maks 2 kalimat. pesanPenyemangat menyebut minimal 1 proyek/perusahaan/pencapaian nyata dari CV.
- pemetaanKompetensi: tiap dari 4 pilar berisi tepat 2 kekuatan dan 1 celah, maks 12 kata per item.
- analisisRisiko: level hanya "Rendah"/"Sedang"/"Tinggi". Nilai risiko tugas pekerjaan tergantikan otomasi/AI: tugas rutin dan manual lebih berisiko, tugas non-rutin berbasis analisis/keputusan/kreativitas lebih tahan. persentaseRisiko 20-45 untuk senior multi-skill, 30-55 untuk fresh grad dengan tugas rutin. faktorRisiko tepat 2 item. penjelasan maks 3 kalimat, konsisten dengan level, dan jika level Sedang/Tinggi sebutkan jalur transisi peran. konteksBenchmark 1 kalimat. sumberKerangka isi persis: "Kerangka Task-Based Automation Risk (Autor, Levy & Murnane, 2003) — posisi rutin/tidak-rutin dan cognitive/manual labor."
- prakiraanPekerjaan.posisiPermintaanTinggi: 3-5 item {posisi, alasan}. Posisi relevan dengan bidang dan level pengguna; alasan 1 kalimat dengan tren pasar spesifik. catatan: 1 kalimat yang menyatakan ini indikatif, bukan jaminan.
- kataKunciJobSeeker.posisi: 6-8 jabatan. keahlian: 8-10 skill.
- kataKunciJobSeeker.rekomendasiKursus: selalu 3-5 item {platform, topik, alasan}. platform pilih salah satu: Skillhub, Karirhub (pelatihan vokasi/sertifikasi nasional), Prakerja (dasar/pemula), Dicoding (pemrograman/IT), Coursera (lanjutan/internasional). topik: maks 6 kata, spesifik, menjawab celah di pemetaanKompetensi atau cvRewriteAdvice. alasan: 1 kalimat yang menyebut celah itu.
- cvRewriteAdvice: tepat 4 item. prioritas hanya "Tinggi"/"Sedang"/"Rendah". masalah dan saranPerbaikan masing-masing 1 kalimat. contohKalimat 1 kalimat, tanpa angka yang tidak ada di CV.
- rekomendasiAkhir: maks 3 kalimat; sebut nama, 1-2 keunggulan, 1 gap utama, 1 target 6-12 bulan.
- quickWins: tepat 3 langkah minggu ini: langkah 1 ±15 menit, langkah 2 ±1 jam, langkah 3 ±3 jam (isi estimasiWaktu sesuai). aksi maks 12 kata, murah/gratis. Untuk pelatihan, arahkan ke Skillhub/Karirhub (Kemnaker) atau Digital Talent Scholarship (Komdigi).

MARKET VALUE (PROFIL KOTA)
Bukan rentang gaji. Buat profil hanya untuk: ${locationsStr}.
Bentuk: objek datar, key = nama lokasi, value = SATU string (bukan objek bersarang). Satu-satunya key tambahan adalah "catatan".
Referensi ekonomi per lokasi (pakai untuk fakta 1 dan 2; jangan ubah jadi indeks/peringkat):
${salaryGuidance}
Tiap value lokasi: maks 5 kalimat, satu kalimat per fakta, urut:
1. Biaya hidup satu orang per bulan, rentang LEBAR dalam mata uang lokal (hemat sampai nyaman), mis. "Rp 5-15 juta/bln", plus label Rendah/Sedang/Tinggi dibanding kota besar lain di negaranya.
2. Pajak penghasilan: gambaran karakter umum (progresif tinggi, flat, bebas pajak, dll). Jangan mengarang persentase.
3. Industri dominan: 2-3 sektor, kaitkan dengan bidang pengguna bila relevan.
4. Budaya kerja: jam kerja, WFH/hybrid, kemacetan/komuter.
5. Kompetisi talent: Rendah/Sedang/Tinggi beserta alasan singkat.
Dilarang memakai skor atau peringkat abstrak ("75/100", "peringkat 3"). Hindari kalimat kosong seperti "kota ini dinamis"; tiap kalimat harus spesifik.
catatan: 1-2 kalimat; biaya hidup dan pajak berasal dari referensi ekonomi di atas (estimasi kasar, bukan indeks resmi seperti Numbeo/Mercer), sedangkan industri, budaya kerja, dan kompetisi berbasis pengetahuan umum, bukan survei Retrokarir.

SKEMA OUTPUT (isi semua nilai kosong/0)
{
  "profilRingkas": { "nama": "", "usia": 0, "bidangKarier": "" },
  "pemetaanKompetensi": {
    "analyticalThinking": { "skor": 0, "kekuatan": [], "celah": [] },
    "resilienceAgility": { "skor": 0, "kekuatan": [], "celah": [] },
    "aiAndDigital": { "skor": 0, "kekuatan": [], "celah": [] },
    "interpersonalLeadership": { "skor": 0, "kekuatan": [], "celah": [] }
  },
  "analisisRisiko": { "level": "", "persentaseRisiko": 0, "konteksBenchmark": "", "faktorRisiko": [], "penjelasan": "", "sumberKerangka": "" },
  "marketValue": { "catatan": "" },
  "ringkasanAwam": { "situasiSekarang": "", "kelebihanUtama": "", "yangPerluDitambah": "", "langkahPertama": "", "pesanPenyemangat": "" },
  "kataKunciJobSeeker": { "posisi": [], "keahlian": [], "rekomendasiKursus": [{ "platform": "", "topik": "", "alasan": "" }] },
  "prakiraanPekerjaan": { "posisiPermintaanTinggi": [{ "posisi": "", "alasan": "" }], "catatan": "" },
  "cvRewriteAdvice": [{ "prioritas": "", "bagianCV": "", "masalah": "", "saranPerbaikan": "", "contohKalimat": "" }],
  "rekomendasiAkhir": "",
  "quickWins": [{ "aksi": "", "alasan": "", "estimasiWaktu": "" }]
}`;
}

const GEMINI_MODELS = (process.env.GEMINI_MODELS || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite,gemini-3.5-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);

// Mencoba model satu per satu: kalau yang pertama gagal/overload/JSON rusak,
// lanjut ke berikutnya. Mengembalikan { data, modelName }.
async function analyzeWithGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey || apiKey === 'YOUR_GEMINI_API_KEY_HERE') {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi di environment variables');
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  let lastErr;

  for (const modelName of GEMINI_MODELS) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          temperature: 0.15,
          topP: 0.75,
          topK: 24,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          responseMimeType: 'application/json',
        },
      });
      const result = await withTimeout(model.generateContent(prompt), AI_TIMEOUT_MS);
      return { data: cleanJsonResponse(result.response.text()), modelName };
    } catch (err) {
      console.warn(`Model ${modelName} gagal: ${err.message}`);
      lastErr = err;
    }
  }
  throw lastErr;
}

// Kata kunci bagian yang lazim muncul di CV/resume (ID & EN). fileFilter
// multer hanya mengecek header Content-Type yang mudah dipalsukan client,
// jadi ini lapisan kedua: memastikan ISI dokumen memang CV, bukan berkas
// lain (invoice, artikel, ebook, dsb.) yang tidak sengaja terunggah.
const CV_SECTION_KEYWORDS = [
  'curriculum vitae', 'daftar riwayat hidup', 'riwayat hidup', 'resume',
  'pengalaman kerja', 'riwayat pekerjaan', 'riwayat organisasi',
  'riwayat pendidikan', 'pendidikan', 'keahlian', 'keterampilan',
  'kemampuan', 'organisasi', 'pelatihan', 'sertifikasi', 'referensi',
  'ringkasan profil', 'profil singkat', 'data pribadi', 'informasi pribadi',
  'kontak', 'work experience', 'professional experience',
  'employment history', 'education', 'skills', 'certifications',
  'summary', 'objective', 'references', 'projects', 'achievements',
  'qualifications', 'work history',
];

const CV_CONTACT_PATTERNS = [
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, // email
  /(?:\+?\d[\d\s().-]{7,}\d)/, // nomor telepon
  /linkedin\.com\/in\//i,
];

// Butuh minimal 1 sinyal kontak (email/telepon/LinkedIn) DAN minimal 2 kata
// kunci bagian CV yang lazim. Dua syarat ini mengurangi risiko dokumen lain
// yang kebetulan menyebut satu-dua kata (mis. "pendidikan" di artikel berita)
// lolos sebagai CV.
function looksLikeCv(text) {
  const lower = text.toLowerCase();
  const keywordHits = CV_SECTION_KEYWORDS.filter(kw => lower.includes(kw)).length;
  const contactHits = CV_CONTACT_PATTERNS.filter(re => re.test(text)).length;
  return contactHits >= 1 && keywordHits >= 2;
}

// pdf-parse (via pdf.js) menulis warning font non-fatal seperti
// "TT: undefined function: 32" langsung ke console.warn untuk PDF hasil
// export tertentu (mis. dari desain/Canva). Redam khusus selama parsing
// agar tidak menutupi log error yang sebenarnya penting.
async function parsePdfQuietly(buffer) {
  const originalWarn = console.warn;
  console.warn = (...args) => {
    if (String(args[0] || '').includes('TT: undefined function')) return;
    originalWarn(...args);
  };
  try {
    return await pdfParse(buffer);
  } finally {
    console.warn = originalWarn;
  }
}

app.post('/api/analyze', upload.single('cv'), async (req, res) => {
  res.setHeader('X-Data-Policy', 'no-storage');

  try {
    // Teks CV bisa dikirim langsung dari frontend (hasil ekstraksi bagian Experience & Education);
    // bila ada, tidak perlu mengunggah/parse PDF lagi.
    const clientText = typeof req.body.cvText === 'string' ? req.body.cvText.trim() : '';
    let cvText;
    if (clientText) {
      cvText = compactCvTextShared(clientText);
      if (!cvText || cvText.trim().length < 50) {
        return res.status(400).json({ error: 'Teks CV terlalu singkat. Pastikan bagian Experience/Education terbaca.', code: 'CV_TEXT_TOO_SHORT' });
      }
    } else {
      if (!req.file) {
        return res.status(400).json({ error: 'File PDF wajib diunggah' });
      }

      // Content-Type dari client (dicek fileFilter multer) gampang dipalsukan;
      // pastikan byte awal file memang signature PDF asli sebelum diparse.
      if (req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({
          error: 'File yang diunggah bukan PDF yang valid. Pastikan Anda mengunggah CV dalam format PDF asli.',
          code: 'NOT_A_PDF',
        });
      }

      let pdfData;
      try {
        pdfData = await parsePdfQuietly(req.file.buffer);
      } catch (parseErr) {
        console.error('PDF parse error:', parseErr);
        return res.status(400).json({
          error: 'File PDF tidak dapat dibaca. Pastikan file tidak rusak dan bukan hasil scan/gambar tanpa teks.',
          code: 'PDF_UNREADABLE',
        });
      }

      if (pdfData.numpages > MAX_PDF_PAGES) {
        return res.status(400).json({
          error: `PDF CV maksimal ${MAX_PDF_PAGES} halaman agar analisis tidak timeout di Netlify`,
          code: 'PDF_TOO_MANY_PAGES',
        });
      }

      const cvText = compactCvText(pdfData.text);

      if (!cvText || cvText.trim().length < 50) {
        return res.status(400).json({
          error: 'Teks dalam PDF tidak dapat dibaca atau terlalu singkat',
        });
      }

      if (!looksLikeCv(cvText)) {
        return res.status(400).json({
          error: 'File yang diunggah sepertinya bukan CV/Resume. Pastikan dokumen berisi bagian seperti pengalaman kerja, pendidikan, dan kontak, lalu unggah ulang.',
          code: 'NOT_A_CV',
        });
      }
    }

    if (!req.body.userData) {
      return res.status(400).json({ error: 'userData wajib diisi' });
    }

    const userData = normalizeUserData(
      typeof req.body.userData === 'string'
        ? parseJsonField(req.body.userData, 'userData')
        : req.body.userData
    );

    const prompt = buildPrompt(cvText, userData);
    const { data: result, modelName } = await analyzeWithGemini(prompt);

    // Normalisasi marketValue — Gemini kadang menghasilkan nested object
    // per lokasi alih-alih string, yang menyebabkan crash di React renderer.
    if (result.marketValue) {
      result.marketValue = normalizeMarketValue(result.marketValue);
    }

    return res.json({
      success: true,
      data: result,
      modelName,
    });
  } catch (err) {
    console.error('Error:', err);

    const raw = err.message || 'Terjadi kesalahan server';
    const isTimeout = raw.toLowerCase().includes('timeout') || raw.toLowerCase().includes('terlalu lama');

    if (isTimeout) {
      return res.status(504).json({
        error: 'Analisis terlalu lama diproses. Gunakan PDF CV maksimal 3 halaman, ringkas bagian sertifikasi, atau ulangi beberapa saat lagi.',
        code: 'AI_TIMEOUT',
      });
    }

    const clean = raw
      .split('[{')[0]
      .split('\n')[0]
      .trim()
      .replace(/\s+/g, ' ');

    const friendly = clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;

    return res.status(500).json({ error: friendly });
  }
});

const MAX_PDF_PAGES_MATCHING = Number(process.env.MAX_PDF_PAGES_MATCHING || 6);
const PRESELECT_LIMIT = Number(process.env.MATCHING_PRESELECT_LIMIT || 5);
const MIN_SCORE = Number(process.env.MATCHING_MIN_SCORE || 40);
const RESULT_LIMIT = Number(process.env.MATCHING_RESULT_LIMIT || 5);

function normalizeMatchingProfile(raw) {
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

app.post('/api/match-formasi', upload.single('cv'), async (req, res) => {
  res.setHeader('X-Data-Policy', 'no-storage');

  try {
    // Teks CV dikirim langsung dari frontend (hasil ekstraksi bagian Experience & Education);
    // bila ada, tidak perlu mengunggah/parse PDF lagi.
    const clientText = typeof req.body.cvText === 'string' ? req.body.cvText.trim() : '';
    let cvText;
    if (clientText) {
      cvText = compactCvTextShared(clientText);
      if (!cvText || cvText.trim().length < 50) {
        return res.status(400).json({ error: 'Teks CV terlalu singkat. Pastikan bagian Experience/Education terbaca.', code: 'CV_TEXT_TOO_SHORT' });
      }
    } else {
      if (!req.file) {
        return res.status(400).json({ error: 'File PDF wajib diunggah' });
      }
      if (req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({ error: 'File yang diunggah bukan PDF yang valid.', code: 'NOT_A_PDF' });
      }

      let pdfData;
      try {
        pdfData = await parsePdfQuietlyShared(req.file.buffer);
      } catch (parseErr) {
        console.error('PDF parse error:', parseErr);
        return res.status(400).json({ error: 'File PDF tidak dapat dibaca. Pastikan file tidak rusak dan bukan hasil scan/gambar tanpa teks.', code: 'PDF_UNREADABLE' });
      }

      if (pdfData.numpages > MAX_PDF_PAGES_MATCHING) {
        return res.status(400).json({ error: `PDF CV maksimal ${MAX_PDF_PAGES_MATCHING} halaman agar analisis tidak timeout`, code: 'PDF_TOO_MANY_PAGES' });
      }

      cvText = compactCvTextShared(pdfData.text);
      if (!cvText || cvText.trim().length < 50) {
        return res.status(400).json({ error: 'Teks dalam PDF tidak dapat dibaca atau terlalu singkat' });
      }
      if (!looksLikeCvShared(cvText)) {
        return res.status(400).json({ error: 'File yang diunggah sepertinya bukan CV/Resume.', code: 'NOT_A_CV' });
      }
    }

    if (!req.body.userData) {
      return res.status(400).json({ error: 'userData wajib diisi' });
    }
    const profile = normalizeMatchingProfile(
      typeof req.body.userData === 'string' ? JSON.parse(req.body.userData) : req.body.userData
    );
    const age = computeAge(profile.birthDate);

    const excluded = new Set(profile.instansiDikecualikan);
    const formasiList = (await getFormasiData()).filter(f => !excluded.has(f.instansi_kode));
    const candidates = preselectCandidates(
      formasiList,
      { age, domisili: profile.domisili, bersediaNasional: profile.bersediaNasional, cvText, disabilitas: profile.penyandangDisabilitas, cumLaude: profile.cumLaude, pernahMenikah: profile.pernahMenikah, sertifikatBahasa: profile.sertifikatBahasa },
      PRESELECT_LIMIT
    );

    if (candidates.length === 0) {
      return res.json({ success: true, age, data: [], note: 'Tidak ada formasi yang memenuhi syarat usia pelamar di dataset saat ini.' });
    }

    const { data: scored, modelName } = await scoreCandidatesWithGemini(cvText, candidates, req.get('x-gemini-key')?.trim());
    console.log('[matching] skor:', scored.map(r => `${r.formasi.jabatan.slice(0, 30)}=${r.skor.pengalaman}/${r.skor.keahlian}/${r.skor.akhir}`).join(' | '));
    return res.json({ success: true, age, ...pickResults(scored, MIN_SCORE, RESULT_LIMIT, profile.cumLaude ? ['Cumlaude'] : []), model: modelName, batas: RESULT_LIMIT, jenjangTerdeteksi: detectJenjang(cvText), fakta: detectFacts(cvText, { domisili: profile.domisili, disabilitas: profile.penyandangDisabilitas, cumLaude: profile.cumLaude, pernahMenikah: profile.pernahMenikah, sertifikatBahasa: profile.sertifikatBahasa }), jurusanTerdeteksi: [...detectJurusanTokens(cvText)].slice(0, 12) });
  } catch (err) {
    console.error('Error:', err);
    const raw = err.message || 'Terjadi kesalahan server';
    const isTimeout = raw.toLowerCase().includes('timeout') || raw.toLowerCase().includes('terlalu lama');

    if (isTimeout) {
      return res.status(504).json({ error: 'Pencocokan terlalu lama diproses. Ulangi beberapa saat lagi.', code: 'AI_TIMEOUT' });
    }

    const clean = raw.split('\n')[0].trim().replace(/\s+/g, ' ');
    const friendly = clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
    return res.status(500).json({ error: friendly });
  }
});

app.post('/api/career-advice', upload.none(), async (req, res) => {
  res.setHeader('X-Data-Policy', 'no-storage');
  try {
    const cvText = compactCvTextShared(typeof req.body.cvText === 'string' ? req.body.cvText.trim() : '');
    if (!cvText || cvText.length < 50) {
      return res.status(400).json({ error: 'Teks CV terlalu singkat.', code: 'CV_TEXT_TOO_SHORT' });
    }
    if (!req.body.userData) return res.status(400).json({ error: 'userData wajib diisi' });
    const p = typeof req.body.userData === 'string' ? JSON.parse(req.body.userData) : req.body.userData;
    if (!p.fullName || !p.birthDate || !p.domisili) {
      return res.status(400).json({ error: 'userData wajib memuat fullName, birthDate, dan domisili' });
    }
    const { data, modelName } = await generateCareerAdvice(
      cvText,
      { fullName: p.fullName, birthDate: p.birthDate, domisili: p.domisili },
      req.get('x-gemini-key')?.trim()
    );
    return res.json({ success: true, data, model: modelName });
  } catch (err) {
    console.error('career-advice error:', err);
    const raw = err.message || 'Terjadi kesalahan server';
    if (raw.toLowerCase().includes('terlalu lama')) {
      return res.status(504).json({ error: 'Nasihat karir terlalu lama diproses. Ulangi beberapa saat lagi.', code: 'AI_TIMEOUT' });
    }
    const clean = raw.split('\n')[0].trim().replace(/\s+/g, ' ');
    return res.status(500).json({ error: clean.length > 200 ? `${clean.slice(0, 200)}...` : clean });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    geminiModel: GEMINI_MODELS.join(','),
    geminiConfigured:
      !!process.env.GEMINI_API_KEY &&
      process.env.GEMINI_API_KEY !== 'YOUR_GEMINI_API_KEY_HERE',
  });
});

app.listen(PORT, () => {
  console.log(`Retrokarir Backend running on http://localhost:${PORT}`);
});