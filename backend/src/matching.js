// Inti logika pencocokan CPNS: aturan keras (gugur), skor lokasi, pra-seleksi
// berbasis kata kunci, dan penggabungan skor akhir. Sengaja dipisah dari
// pemanggilan Gemini (lihat buildMatchingPrompt/parseMatchingResponse di bawah)
// supaya logika aturan keras & scoring bisa diuji unit tanpa butuh API key.

export function computeAge(birthDateIso, now = new Date()) {
  const dob = new Date(birthDateIso);
  let age = now.getFullYear() - dob.getFullYear();
  const m = now.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
  return age;
}

// Aturan keras (gugur) — TIDAK pernah diserahkan ke AI untuk diputuskan.
// Mengembalikan true jika pelamar boleh lanjut (tidak gugur usia).
// Jika syarat usia tidak dinyatakan di dokumen (null), tidak menggugurkan.
export function passesAgeRule(formasi, age) {
  const s = formasi.syarat || {};
  if (!Number.isFinite(s.usia_min) || !Number.isFinite(s.usia_max)) return true;
  return age >= s.usia_min && age <= s.usia_max;
}

// Fakta dari CV untuk aturan keras jenis formasi: IPK/GPA, predikat cum laude,
// dan penyebutan disabilitas. Semuanya deterministik (tanpa AI).
const CUM_LAUDE_GPA = 3.51; // batas umum predikat cum laude (skala 4,00)

export function detectGpa(cvText) {
  const re = /(?:\bipk\b|\bgpa\b|grade point average|indeks prestasi(?: kumulatif)?)[^0-9\n]{0,15}(\d(?:[.,]\d{1,2})?)/gi;
  for (const m of String(cvText || '').matchAll(re)) {
    const v = parseFloat(m[1].replace(',', '.'));
    if (v > 0 && v <= 4) return v;
  }
  return null;
}

// true/false bila bisa ditentukan; null bila tidak ada IPK maupun kata "cum laude".
export function detectCumLaude(cvText, gpa = detectGpa(cvText)) {
  if (/cum\s*laude|dengan pujian|with (high )?honou?rs|summa cum|magna cum/i.test(String(cvText || ''))) return true;
  if (gpa != null) return gpa >= CUM_LAUDE_GPA;
  return null;
}

export function detectDisability(cvText) {
  return /disabilit|difabel|penyandang\s+cacat/i.test(String(cvText || ''));
}

// Disabilitas dan cum laude ditentukan dari centang di formulir (bukan dari teks CV), dan formasi
// Putra-Putri Papua dari domisili di pulau Papua (bukan dari CV).
export function detectFacts(cvText, { domisili = '', disabilitas = false, cumLaude = false, pernahMenikah = false, sertifikatBahasa = false } = {}) {
  const ipk = detectGpa(cvText);
  return { ipk, cumLaude: !!cumLaude, disabilitas: !!disabilitas, pernahMenikah: !!pernahMenikah, sertifikatBahasa: !!sertifikatBahasa, papua: /papua/i.test(String(domisili || '')) };
}

// Aturan keras berdasarkan jenis formasi & IPK. Jenis khusus hanya relevan bila
// pelamar membuktikannya: Disabilitas harus dicentang di formulir, Cumlaude harus
// dicentang di formulir, Putra-Putri Papua hanya untuk
// domisili di pulau Papua.
const RE_BAHASA = /toefl|ielts|toeic|sertifikat\s+(kemampuan\s+)?bahasa|kemampuan\s+bahasa|bahasa\s+(inggris|asing|mandarin|arab|jepang|korea|jerman|prancis|rusia)/i;

// Formasi yang mensyaratkan sertifikat bahasa (TOEFL/IELTS/TOEIC, dll.).
export function requiresLanguageCert(formasi) {
  const s = formasi.syarat || {};
  // Semua formasi Kemenlu mewajibkan sertifikat bahasa (nilai minimal tidak dinyatakan).
  return !!s.toefl_min || formasi.instansi_kode === 'kemenlu' || (s.syarat_khusus || []).some(k => RE_BAHASA.test(String(k)));
}

export function passesJenisRule(formasi, facts) {
  switch (formasi.jenis_formasi) {
    case 'Disabilitas': return !!facts.disabilitas;
    case 'Cumlaude': return facts.cumLaude === true;
    case 'Putra-Putri Papua': return !!facts.papua;
    default: break;
  }
  // Formasi yang mensyaratkan sertifikat bahasa gugur bila pelamar tidak memilikinya.
  if (!facts.sertifikatBahasa && requiresLanguageCert(formasi)) return false;
  // Formasi yang mensyaratkan belum menikah (boleh_menikah === false) gugur bagi yang sudah/pernah menikah.
  if (facts.pernahMenikah && (formasi.syarat || {}).boleh_menikah === false) return false;
  const min = (formasi.syarat || {}).ipk_min;
  if (min != null && facts.ipk != null && facts.ipk < min) return false;
  return true;
}

// Deteksi jenjang pendidikan dari teks CV (heuristik berbasis kata kunci).
// Mengembalikan daftar nama jenjang persis seperti di dataset formasi. Jika
// kosong (tidak terdeteksi), aturan jenjang tidak dipakai agar tidak salah gugur.
const JENJANG_PATTERNS = [
  ['Diploma III/Sarjana Muda', /\bD-?3\b|diploma\s*(iii|3)\b|sarjana\s+muda|\bA\.?\s?Md\b|associate\s+(degree|of)\b/i],
  ['Diploma IV', /\bD-?4\b|diploma\s*(iv|4)\b|\bS\.?\s?ST\b/i],
  ['S-1/Sarjana', /\bS-?1\b|\bsarjana\b(?!\s+muda)|\bbachelor\b|\bB\.?\s?(Sc|Eng|Comp|A)\b|\bS\.\s?(Kom|T|E|H|Pd|Sos|Si|Ak|Ds|Hum|Psi|IP|AP|Farm|KM)\b/i],
  ['S-2', /\bS-?2\b|\bmaster'?s?\s+(of|degree|in)\b|\bmagister\b/i],
  ['S-3/Doktor', /\bS-?3\b|\bph\.?d\b|\bdoctor(ate)?\b|\bdoktor\b/i],
  ['Profesi', /\b(ners|apoteker|profesi\s+(dokter|ners|apoteker|insinyur))\b/i],
];
export function detectJenjang(cvText) {
  const text = String(cvText || '');
  return JENJANG_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

// Aturan keras jenjang: formasi hanya relevan bila jenjangnya termasuk yang
// dimiliki pelamar. Tidak diterapkan bila jenjang pelamar tidak terdeteksi.
export function passesJenjangRule(formasi, jenjangPelamar) {
  if (!jenjangPelamar || jenjangPelamar.length === 0) return true;
  const req = formasi.jenjang || [];
  if (req.length === 0) return true;
  return req.some(j => jenjangPelamar.includes(j));
}

// Aturan keras jurusan: bandingkan bidang studi pelamar (dari bagian
// "Education/Pendidikan" CV saja, bukan seluruh CV) dengan daftar jurusan
// formasi. Istilah Inggris dipetakan ke istilah di dataset. Kata umum (ilmu,
// teknik, sains, dst.) diabaikan agar tidak mencocokkan sembarang jurusan.
const EN_ID = {
  computer: 'komputer', computing: 'komputer', system: 'sistem', systems: 'sistem',
  information: 'informasi', informatics: 'informatika', management: 'manajemen',
  economics: 'ekonomi', economy: 'ekonomi', accounting: 'akuntansi', law: 'hukum',
  statistics: 'statistika', mathematics: 'matematika', industrial: 'industri',
  civil: 'sipil', mechanical: 'mesin', electrical: 'elektro', electronics: 'elektronika',
  communication: 'komunikasi', communications: 'komunikasi', agriculture: 'pertanian',
  medicine: 'kedokteran', nursing: 'keperawatan', psychology: 'psikologi', public: 'publik',
  administration: 'administrasi', business: 'bisnis', finance: 'keuangan',
  architecture: 'arsitektur', chemistry: 'kimia', physics: 'fisika', biology: 'biologi',
  environmental: 'lingkungan', telecommunication: 'telekomunikasi', geodesy: 'geodesi',
  pharmacy: 'farmasi', education: 'pendidikan', english: 'inggris', government: 'pemerintahan',
  informatics: 'informatika', software: 'perangkat', network: 'jaringan', networks: 'jaringan',
  literature: 'sastra', language: 'bahasa', languages: 'bahasa', sociology: 'sosiologi',
  anthropology: 'antropologi', politics: 'politik', political: 'politik', international: 'internasional',
  relations: 'hubungan', tourism: 'pariwisata', hospitality: 'perhotelan', marketing: 'pemasaran',
  banking: 'perbankan', taxation: 'perpajakan', tax: 'pajak', audit: 'audit', forestry: 'kehutanan',
  fisheries: 'perikanan', marine: 'kelautan', animal: 'peternakan', husbandry: 'peternakan',
  veterinary: 'kedokteran', dentistry: 'kedokteran', midwifery: 'kebidanan', health: 'kesehatan',
  nutrition: 'gizi', epidemiology: 'epidemiologi', biotechnology: 'bioteknologi', geology: 'geologi',
  mining: 'pertambangan', petroleum: 'perminyakan', aerospace: 'penerbangan', naval: 'perkapalan',
  urban: 'perkotaan', regional: 'wilayah', planning: 'perencanaan', development: 'pembangunan',
  library: 'perpustakaan', archive: 'kearsipan', psychology: 'psikologi', theology: 'teologi',
  islamic: 'islam', religion: 'agama', sharia: 'syariah', physics: 'fisika', geography: 'geografi',
  logistics: 'logistik', transportation: 'transportasi', electrical: 'elektro', mechatronics: 'mekatronika',
  robotics: 'robotika', multimedia: 'multimedia', design: 'desain', art: 'seni', arts: 'seni',
  journalism: 'jurnalistik', accounting: 'akuntansi', actuarial: 'aktuaria', datascience: 'data',
};
const VOCAB_CACHE = new WeakMap();
function datasetVocab(formasiList) {
  let v = VOCAB_CACHE.get(formasiList);
  if (!v) {
    v = new Set();
    for (const f of formasiList) for (const j of f.jurusan || []) for (const t of jurusanTokens(j)) v.add(t);
    VOCAB_CACHE.set(formasiList, v);
  }
  return v;
}
function commonPrefixLen(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
const JURUSAN_GENERIC = new Set([
  'ilmu', 'teknik', 'teknologi', 'sains', 'terapan', 'pendidikan', 'program', 'studi', 'dan',
  'iii', 'bachelor', 'master', 'degree', 'university', 'universitas', 'faculty', 'fakultas',
  'institute', 'institut', 'school', 'sekolah', 'tinggi', 'engineering', 'science', 'sciences',
  'technology', 'applied', 'cum', 'laude', 'honors', 'gpa', 'graduated', 'certificate', 'number',
]);

export function extractEducationText(cvText) {
  const text = String(cvText || '');
  const re = /^[ \t]*(education|educational background|pendidikan|riwayat pendidikan)[ \t]*$/gim;
  const parts = [];
  for (const m of text.matchAll(re)) parts.push(text.slice(m.index + m[0].length, m.index + m[0].length + 320));
  return parts.join('\n');
}

function jurusanTokens(text) {
  const out = new Set();
  for (const raw of tokenize(text)) {
    const t = EN_ID[raw] || raw;
    if (!JURUSAN_GENERIC.has(t) && !/^\d+$/.test(t) && t.length > 3) out.add(t);
  }
  return out;
}

// Tanda tangan bidang studi pelamar: istilah di bagian pendidikan CV yang juga
// ada di kosakata jurusan dataset (cocok persis atau berawalan sama >= 6 huruf).
// Kosong bila tidak terdeteksi, sehingga aturan jurusan tidak dipakai.
export function detectJurusanTokens(cvText, vocab) {
  const raw = jurusanTokens(extractEducationText(cvText));
  if (!vocab) return raw;
  const sig = new Set();
  for (const t of raw) {
    if (vocab.has(t)) { sig.add(t); continue; }
    for (const v of vocab) if (commonPrefixLen(t, v) >= 6) sig.add(v);
  }
  return sig;
}

// true jika jurusan pelamar sesuai salah satu jurusan formasi. Tidak
// diterapkan bila bidang studi pelamar tak terdeteksi atau formasi tanpa daftar jurusan.
export function passesJurusanRule(formasi, sig) {
  if (!sig || sig.size === 0) return true;
  const list = formasi.jurusan || [];
  if (list.length === 0) return true;
  return list.some(j => { for (const t of jurusanTokens(j)) if (sig.has(t)) return true; return false; });
}

// Aturan keras lokasi: bila pelamar TIDAK bersedia ditempatkan di seluruh
// Indonesia, hanya formasi di provinsi domisilinya (atau multi-provinsi yang
// memuatnya) yang relevan. Bila bersedia, semua lokasi dipertimbangkan.
export function passesLocationRule(formasi, domisili, bersediaNasional) {
  if (bersediaNasional) return true;
  const prov = formasi.lokasi_provinsi || '';
  return prov === domisili || (prov.startsWith('Multi-provinsi') && prov.includes(domisili));
}

const LOCATION_SCORE = { SAME_PROVINCE: 100, NASIONAL_BERSEDIA: 70, NASIONAL_TIDAK_BERSEDIA: 40, OTHER_PROVINCE: 50 };

// Skor lokasi 0-100. "Nasional" diberi 70 hanya jika pelamar menandai bersedia
// ditempatkan di mana saja; jika tidak, tetap disertakan (bukan digugurkan)
// tapi dengan skor lebih rendah, karena penempatan riilnya tidak pasti sesuai
// preferensi pelamar.
export function locationScore(formasiProvinsi, userDomisili, bersediaNasional) {
  if (!formasiProvinsi) return LOCATION_SCORE.OTHER_PROVINCE;
  const isMulti = formasiProvinsi.startsWith('Multi-provinsi') && formasiProvinsi.includes(userDomisili);
  if (formasiProvinsi === userDomisili || isMulti) return LOCATION_SCORE.SAME_PROVINCE;
  if (formasiProvinsi === 'Nasional' || formasiProvinsi === 'Seluruh Indonesia') {
    return bersediaNasional ? LOCATION_SCORE.NASIONAL_BERSEDIA : LOCATION_SCORE.NASIONAL_TIDAK_BERSEDIA;
  }
  return LOCATION_SCORE.OTHER_PROVINCE;
}

const STOPWORDS = new Set([
  'yang', 'dan', 'atau', 'dengan', 'untuk', 'pada', 'dari', 'serta', 'dalam',
  'the', 'and', 'or', 'for', 'with', 'from', 'tahun', 'bulan', 'tingkat',
]);

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2 && !STOPWORDS.has(t));
}

function keywordOverlapScore(cvTokenSet, formasi) {
  const text = [formasi.jabatan, ...(formasi.jurusan || []), ...(formasi.jenjang || [])].join(' ');
  let hits = 0;
  for (const t of tokenize(text)) if (cvTokenSet.has(t)) hits++;
  return hits;
}

// Mengelompokkan baris formasi yang jabatannya sama persis dalam satu instansi
// (banyak baris formasi adalah jabatan identik di unit kerja/lokasi berbeda,
// dengan deskripsi tugas generik yang sama) — per grup, ambil satu baris
// representatif dengan skor lokasi tertinggi, plus total kuota gabungan &
// daftar provinsi yang tersedia, supaya tidak memenuhi slot pra-seleksi
// dengan duplikat jabatan yang sama.
function groupByJabatan(candidates) {
  const groups = new Map();
  for (const c of candidates) {
    const key = `${c.formasi.instansi_kode}::${c.formasi.jabatan}::${c.formasi.jenis_formasi || ''}`;
    const existing = groups.get(key);
    if (!existing || c.lokasi > existing.lokasi) {
      groups.set(key, { ...c, kuotaTotal: (existing?.kuotaTotal || 0) + (c.formasi.kuota || 0), provinsiLain: existing ? [...existing.provinsiLain, c.formasi.lokasi_provinsi] : [c.formasi.lokasi_provinsi] });
    } else {
      existing.kuotaTotal += c.formasi.kuota || 0;
      existing.provinsiLain.push(c.formasi.lokasi_provinsi);
    }
  }
  return [...groups.values()];
}

// Pra-seleksi: terapkan aturan keras usia, hitung skor lokasi, kelompokkan
// per jabatan, ranking berdasar skor lokasi + kecocokan kata kunci CV, lalu
// pangkas ke `limit` kandidat sebelum dikirim ke Gemini (mengendalikan ukuran
// prompt & risiko timeout Netlify, sesuai arsitektur yang disepakati).
export function preselectCandidates(formasiList, { age, domisili, bersediaNasional, cvText, disabilitas = false, cumLaude = false, pernahMenikah = false, sertifikatBahasa = false }, limit = 25) {
  const cvTokenSet = new Set(tokenize(cvText));

  const jenjangPelamar = detectJenjang(cvText);
  const jurusanSig = detectJurusanTokens(cvText, datasetVocab(formasiList));
  const facts = detectFacts(cvText, { domisili, disabilitas, cumLaude, pernahMenikah, sertifikatBahasa });
  const baseRule = f => passesAgeRule(f, age) && passesJenjangRule(f, jenjangPelamar) && passesJenisRule(f, facts);
  const lokasiRule = f => passesLocationRule(f, domisili, bersediaNasional);
  let pool = formasiList.filter(f => baseRule(f) && lokasiRule(f) && passesJurusanRule(f, jurusanSig));
  // Jika aturan jurusan menghabiskan semua formasi (mis. istilah jurusan tak
  // terpetakan), jangan menggugurkan: serahkan penilaian jurusan ke Gemini.
  if (pool.length === 0 && jurusanSig.size > 0) pool = formasiList.filter(f => baseRule(f) && lokasiRule(f));
  const eligible = pool
    .map(formasi => ({
      formasi,
      lokasi: locationScore(formasi.lokasi_provinsi, domisili, bersediaNasional),
    }));

  const grouped = groupByJabatan(eligible);

  const scored = grouped.map(g => ({
    ...g,
    keyword: keywordOverlapScore(cvTokenSet, g.formasi),
  }));

  scored.sort((a, b) => (b.lokasi * 2 + b.keyword) - (a.lokasi * 2 + a.keyword));

  // Formasi khusus yang pelamar ikut (Cumlaude/Disabilitas/Papua) sering kalah
  // peringkat dari formasi Umum, padahal itu opsi yang sengaja dicentang. Sisihkan
  // beberapa slot untuk tiap jenis khusus agar tetap muncul.
  const special = [];
  if (cumLaude) special.push('Cumlaude');
  if (disabilitas) special.push('Disabilitas');
  if (facts.papua) special.push('Putra-Putri Papua');
  // Cumlaude yang dicentang diprioritaskan: mendapat jatah lebih besar (sekitar 60% slot).
  const slotsFor = jenis => (jenis === 'Cumlaude' ? Math.max(1, Math.ceil(limit * 0.6)) : Math.max(1, Math.floor(limit / 3)));
  const keep = new Set();
  for (const jenis of special) {
    scored.filter(x => x.formasi.jenis_formasi === jenis).slice(0, slotsFor(jenis)).forEach(x => keep.add(x));
  }
  for (const x of scored) { if (keep.size >= limit) break; keep.add(x); }
  return scored.filter(x => keep.has(x)).slice(0, limit);
}

export function combineScore({ pengalaman, keahlian, lokasi }) {
  const p = Number.isFinite(pengalaman) ? pengalaman : 0;
  const k = Number.isFinite(keahlian) ? keahlian : 0;
  return Math.round(p * 0.55 + k * 0.25 + lokasi * 0.20);
}

// Satu panggilan Gemini gabungan: minta skor "pengalaman" & "keahlian" untuk
// SELURUH kandidat sekaligus dalam satu respons JSON (bukan satu panggilan per
// kandidat), sesuai keputusan arsitektur untuk menghindari risiko timeout
// Netlify Function dari banyak panggilan AI berurutan.
// Memangkas daftar teks panjang (jurusan/syarat khusus) agar prompt tidak
// membengkak: item ditambahkan sampai batas karakter, sisanya diringkas.
function capList(items, maxChars) {
  const out = [];
  let used = 0;
  for (const it of items || []) {
    const t = String(it);
    if (used + t.length > maxChars) { out.push(`(+${items.length - out.length} lainnya)`); break; }
    out.push(t);
    used += t.length;
  }
  return out;
}
const MAX_JURUSAN_CHARS = 400;
const MAX_SYARAT_CHARS = 600;

const JENJANG_PREFIX_PROMPT = { 'S-1/Sarjana': 'S-1', 'Diploma IV': 'D-IV', 'Diploma III/Sarjana Muda': 'D-III', 'S-2': 'S-2', 'S-3/Doktor': 'S-3' };

// Urutan jurusan untuk prompt: yang sejenjang dengan pelamar dan memuat bidang
// studinya lebih dulu, supaya tidak terpotong oleh batas karakter.
function jurusanForPrompt(list, jenjangPelamar, tokens) {
  let arr = (list || []).slice();
  const prefixes = jenjangPelamar.map(j => JENJANG_PREFIX_PROMPT[j]).filter(Boolean);
  const byLevel = prefixes.length ? arr.filter(j => prefixes.some(p => String(j).toUpperCase().startsWith(p + ' '))) : [];
  if (byLevel.length) arr = byLevel;
  const toks = [...tokens].map(t => t.toLowerCase());
  const rank = j => (toks.some(t => String(j).toLowerCase().includes(t)) ? 0 : 1);
  return arr.map((j, i) => [j, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
}

export function buildMatchingPrompt(cvText, candidates) {
  const jenjangPelamar = detectJenjang(cvText);
  const jurusanTokensPelamar = detectJurusanTokens(cvText);
  const list = candidates.map((c, i) => ({
    idx: i,
    jabatan: c.formasi.jabatan,
    instansi: c.formasi.instansi_nama,
    jenjang: c.formasi.jenjang,
    jurusan: capList(jurusanForPrompt(c.formasi.jurusan, jenjangPelamar, jurusanTokensPelamar), MAX_JURUSAN_CHARS),
    syarat_khusus: capList(c.formasi.syarat?.syarat_khusus, MAX_SYARAT_CHARS),
  }));

  return `Anda adalah asisten pencocokan CPNS. Nilai seberapa cocok CV pelamar berikut dengan setiap daftar jabatan di bawah.

CV PELAMAR (fokus hanya pada RIWAYAT PENDIDIKAN dan RIWAYAT PEKERJAAN/pengalaman; abaikan nama, tanggal lahir, alamat, dan data pribadi lainnya)
${cvText}

DAFTAR JABATAN (nilai SEMUA, berdasar idx)
${JSON.stringify(list, null, 1)}

ATURAN
1. "pengalaman": 0-100, seberapa relevan riwayat pekerjaan (juga magang/organisasi/proyek) di CV terhadap tugas jabatan ini.
2. "keahlian": 0-100, seberapa cocok latar belakang pendidikan (jenjang, jurusan) beserta skill/sertifikasi di CV dengan syarat jenjang, jurusan, dan syarat_khusus jabatan ini.
3. Jurusan dianggap SESUAI bila sama persis ATAU serumpun/setara dengan salah satu jurusan di daftar (mis. Sistem Komputer, Teknik Komputer, Ilmu Komputer, Teknik Informatika, Sistem Informasi, dan Teknologi Informasi saling serumpun). Jangan menolak hanya karena nama jurusannya tidak persis sama. Hanya jika bidang studinya benar-benar berbeda (mis. Hukum untuk jabatan teknik), "keahlian" maksimal 20.
4. Jangan mengarang fakta yang tidak ada di CV. Jika CV tidak menyebut apa pun yang relevan, beri skor rendah (di bawah 40), jangan menebak tinggi.
5. Output HANYA satu objek JSON valid, tanpa markdown, sesuai skema berikut — satu entri per idx, urutan bebas:
{ "hasil": [ { "idx": 0, "pengalaman": 0, "keahlian": 0, "alasan": "" } ] }
"alasan": maksimal 1 kalimat singkat kenapa skor itu diberikan.`;
}

export function parseMatchingResponse(raw, candidates) {
  const cleaned = String(raw || '').replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
  const parsed = JSON.parse(cleaned);
  const byIdx = new Map((parsed.hasil || []).map(h => [h.idx, h]));

  return candidates.map((c, i) => {
    const h = byIdx.get(i) || {};
    const pengalaman = Number.isFinite(h.pengalaman) ? h.pengalaman : 0;
    const keahlian = Number.isFinite(h.keahlian) ? h.keahlian : 0;
    const skorAkhir = combineScore({ pengalaman, keahlian, lokasi: c.lokasi });
    return {
      formasi: c.formasi,
      kuotaTotal: c.kuotaTotal,
      skor: { pengalaman, keahlian, lokasi: c.lokasi, akhir: skorAkhir },
      alasan: h.alasan || '',
    };
  }).sort((a, b) => b.skor.akhir - a.skor.akhir || (b.kuotaTotal || 0) - (a.kuotaTotal || 0));
}


// Menyaring hasil Gemini: buang yang jurusannya tidak sesuai (keahlian <= 20)
// atau skor akhir di bawah ambang. Jumlah hasil boleh kurang dari batas maksimal.
export function filterRelevant(scored, minScore = 40) {
  return (scored || []).filter(r => r.skor.keahlian > 20 && r.skor.akhir >= minScore);
}

// Hasil yang relevan ditampilkan lebih dulu; sisanya (kecocokan kurang) tetap
// ditampilkan sebagai opsi lain, ditandai `rendah`, sampai maksimal `limit`.
export function pickResults(scored, minScore = 40, limit = 10, prioritasJenis = []) {
  const all = [...(scored || [])].sort((a, b) => b.skor.akhir - a.skor.akhir);
  // Jenis yang diprioritaskan (mis. Cumlaude yang dicentang) tampil lebih dulu di antara yang relevan.
  const pri = r => (prioritasJenis.includes(r.formasi.jenis_formasi) ? 0 : 1);
  const relevant = filterRelevant(all, minScore).sort((a, b) => pri(a) - pri(b) || b.skor.akhir - a.skor.akhir);
  const isRel = new Set(relevant);
  const others = all.filter(r => !isRel.has(r)).map(r => ({ ...r, rendah: true }));
  const data = [...relevant, ...others].slice(0, limit);
  return { data, jumlahRelevan: Math.min(relevant.length, limit), dinilai: all.length };
}
