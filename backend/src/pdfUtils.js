// Util bersama untuk parsing PDF & multipart, dipakai oleh fitur CV analysis
// (analyze.js) maupun fitur matching CPNS (match-formasi) — diekstrak di sini
// supaya tidak diduplikasi ulang seperti pola lama analyze.js vs backend/src/index.js.
import pdfParse from 'pdf-parse/lib/pdf-parse.js';

export const CV_SECTION_KEYWORDS = [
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

export const CV_CONTACT_PATTERNS = [
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/i,
  /(?:\+?\d[\d\s().-]{7,}\d)/,
  /linkedin\.com\/in\//i,
];

// Butuh minimal 1 sinyal kontak DAN minimal 2 kata kunci bagian CV yang lazim,
// supaya dokumen lain (artikel, invoice) yang kebetulan menyebut satu-dua kata
// tidak lolos sebagai CV.
export function looksLikeCv(text) {
  const lower = text.toLowerCase();
  const keywordHits = CV_SECTION_KEYWORDS.filter(kw => lower.includes(kw)).length;
  const contactHits = CV_CONTACT_PATTERNS.filter(re => re.test(text)).length;
  return contactHits >= 1 && keywordHits >= 2;
}

// pdf-parse (via pdf.js) menulis warning font non-fatal ke console.warn untuk
// PDF hasil export tertentu — redam khusus selama parsing.
export async function parsePdfQuietly(buffer) {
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

export function compactCvText(text = '', maxChars = Number(process.env.MAX_CV_CHARS || 24000)) {
  const clean = String(text || '')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (clean.length <= maxChars) return clean;

  const headSize = Math.floor(maxChars * 0.72);
  const tailSize = Math.floor(maxChars * 0.28);
  const head = clean.slice(0, headSize).trim();
  const tail = clean.slice(-tailSize).trim();

  return `${head}\n\n[...CV DIPERSINGKAT OTOMATIS UNTUK MENCEGAH TIMEOUT NETLIFY...]\n\n${tail}`;
}

export function getHeader(headers, name) {
  const lower = name.toLowerCase();
  const foundKey = Object.keys(headers || {}).find(key => key.toLowerCase() === lower);
  return foundKey ? headers[foundKey] : '';
}

export function parseJsonField(value, fieldName) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${fieldName} harus berupa JSON valid`);
  }
}

// Parser multipart/form-data minimal tanpa dependency tambahan (dipakai Netlify
// Function, yang menerima body mentah, bukan lewat middleware seperti multer).
export function parseMultipart(buffer, boundary) {
  const parts = [];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const CRLFCRLF = Buffer.from('\r\n\r\n');

  function indexOf(buf, search, start = 0) {
    for (let i = start; i <= buf.length - search.length; i++) {
      let found = true;
      for (let j = 0; j < search.length; j++) {
        if (buf[i + j] !== search[j]) { found = false; break; }
      }
      if (found) return i;
    }
    return -1;
  }

  let pos = 0;
  while (pos < buffer.length) {
    const bStart = indexOf(buffer, boundaryBuf, pos);
    if (bStart === -1) break;
    pos = bStart + boundaryBuf.length;

    if (buffer[pos] === 45 && buffer[pos + 1] === 45) break;
    if (buffer[pos] === 13 && buffer[pos + 1] === 10) pos += 2;

    const headerEnd = indexOf(buffer, CRLFCRLF, pos);
    if (headerEnd === -1) break;

    const headerStr = buffer.slice(pos, headerEnd).toString('utf8');
    pos = headerEnd + 4;

    const nextBoundary = indexOf(buffer, boundaryBuf, pos);
    const dataEnd = nextBoundary === -1 ? buffer.length : nextBoundary - 2;
    const data = buffer.slice(pos, dataEnd);

    const nameMatch = headerStr.match(/name="([^"]+)"/);
    const filenameMatch = headerStr.match(/filename="([^"]+)"/);

    if (nameMatch) {
      parts.push({
        name: nameMatch[1],
        filename: filenameMatch?.[1] || null,
        data,
        value: filenameMatch ? null : data.toString('utf8'),
      });
    }

    pos = nextBoundary === -1 ? buffer.length : nextBoundary;
  }

  return parts;
}

export function withTimeout(promise, ms, timeoutMessage) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
