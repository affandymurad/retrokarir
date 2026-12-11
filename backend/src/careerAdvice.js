// Nasihat karir ringkas ala Retrokarir untuk pelamar CPNS: ringkasan &
// rekomendasi, kata kunci & kursus (alternatif non-CPNS), dan langkah cepat.
import { computeAge } from './matching.js';
import { generateJson, resolveApiKey } from './geminiCall.js';

const MAX_OUTPUT_TOKENS = Number(process.env.CAREER_MAX_OUTPUT_TOKENS || 2600);

export function buildCareerPrompt(cvText, profile) {
  const age = computeAge(profile.birthDate);
  return `Anda adalah Retrokarir: mentor karier senior untuk pelamar CPNS di Indonesia. Beri nasihat singkat berdasarkan CV di bawah.

DATA PENGGUNA
Nama: ${profile.fullName}
Usia: ${age} tahun
Domisili: ${profile.domisili}

CV (bagian pengalaman & pendidikan)
${cvText}

ATURAN
1. Output HANYA satu objek JSON valid sesuai skema, tanpa markdown dan tanpa teks lain.
2. Tulis dalam Bahasa Indonesia formal, kalimat pendek, mudah dipahami.
3. Jangan mengarang fakta yang tidak ada di CV. Jika tidak ada angka di CV, jangan menulis angka pasti.
4. Fokus pasar kerja dan peluang di Indonesia. ABAIKAN peluang, kota, dan sertifikasi untuk luar negeri.
5. Hindari hiperbola ("talenta langka", "kelas dunia", "jaminan", "sudah pasti").
6. Rekomendasi realistis untuk 6-12 bulan.

ISI FIELD
- ringkasan: tiap sub-field maks 2 kalimat. target6Sampai12Bulan: 1 target konkret. pesanPenyemangat menyebut minimal 1 proyek/perusahaan/pencapaian nyata dari CV.
- kataKunci: ALTERNATIF bila pengguna ingin mencoba jalur selain CPNS (swasta/BUMN/freelance). posisi: tepat 6 jabatan. keahlian: tepat 8 skill. rekomendasiKursus: tepat 3 item {platform, topik, alasan}; platform salah satu dari Skillhub, Karirhub, Prakerja, Dicoding, Coursera, Google Career Certificates; alasan 1 kalimat.
- quickWins: tepat 3 langkah minggu ini: estimasiWaktu "15 menit", "1 jam", "3 jam". aksi maks 12 kata, murah/gratis, boleh terkait persiapan seleksi CPNS.

SKEMA OUTPUT
{
  "ringkasan": { "situasiSekarang": "", "kelebihanUtama": "", "yangPerluDitambah": "", "target6Sampai12Bulan": "", "pesanPenyemangat": "" },
  "kataKunci": { "posisi": [], "keahlian": [], "rekomendasiKursus": [{ "platform": "", "topik": "", "alasan": "" }] },
  "quickWins": [{ "aksi": "", "alasan": "", "estimasiWaktu": "" }]
}`;
}

const str = v => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const strList = v => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

export function parseCareerResponse(raw) {
  const cleaned = String(raw || '').replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
  const j = JSON.parse(cleaned);
  const r = j.ringkasan || {};
  const k = j.kataKunci || {};
  return {
    ringkasan: {
      situasiSekarang: str(r.situasiSekarang),
      kelebihanUtama: str(r.kelebihanUtama),
      yangPerluDitambah: str(r.yangPerluDitambah),
      target6Sampai12Bulan: str(r.target6Sampai12Bulan),
      pesanPenyemangat: str(r.pesanPenyemangat),
    },
    kataKunci: {
      posisi: strList(k.posisi),
      keahlian: strList(k.keahlian),
      rekomendasiKursus: (Array.isArray(k.rekomendasiKursus) ? k.rekomendasiKursus : [])
        .map(c => ({ platform: str(c?.platform), topik: str(c?.topik), alasan: str(c?.alasan) }))
        .filter(c => c.topik),
    },
    quickWins: (Array.isArray(j.quickWins) ? j.quickWins : [])
      .map(q => ({ aksi: str(q?.aksi), alasan: str(q?.alasan), estimasiWaktu: str(q?.estimasiWaktu) }))
      .filter(q => q.aksi),
  };
}

export async function generateCareerAdvice(cvText, profile, userApiKey) {
  const apiKey = resolveApiKey(userApiKey);
  return generateJson(buildCareerPrompt(cvText, profile), {
    apiKey,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    temperature: 0.2,
    tag: 'career',
    timeoutMessage: 'Nasihat karir membutuhkan waktu terlalu lama. Ulangi beberapa saat lagi.',
    parse: parseCareerResponse,
  });
}
