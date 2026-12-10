import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Sumber dataset: untuk sekarang dibaca dari file lokal (hasil pruning dari
// LacakFormasi CPNS 2026, lihat cpns2026/scripts pruning). Arsitektur yang
// disepakati: dataset nantinya di-host terpisah (mis. raw.githubusercontent.com)
// dan di-fetch sekali saat cold start, bukan ikut ter-bundle ke paket function —
// ganti FORMASI_SOURCE_URL di bawah begitu file sudah di-push ke GitHub.
const FORMASI_SOURCE_URL = process.env.FORMASI_SOURCE_URL || '';
const LOCAL_FALLBACK_PATH = path.join(__dirname, '..', '..', 'data', 'formasi-retrokarir.json');

let cachedData = null;
let cachedAt = 0;
const CACHE_TTL_MS = Number(process.env.FORMASI_CACHE_TTL_MS || 15 * 60 * 1000);

async function loadFromUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal fetch dataset formasi: HTTP ${res.status}`);
  return res.json();
}

async function loadFromLocalFile() {
  const raw = await readFile(LOCAL_FALLBACK_PATH, 'utf8');
  return JSON.parse(raw);
}

// Mengembalikan array formasi (sudah dipangkas), dengan cache in-memory per
// proses — cocok untuk cold start Netlify Function (sekali per instance
// hangat) maupun server Express long-running (di-refresh tiap CACHE_TTL_MS).
export async function getFormasiData() {
  const now = Date.now();
  if (cachedData && now - cachedAt < CACHE_TTL_MS) return cachedData;

  cachedData = FORMASI_SOURCE_URL
    ? await loadFromUrl(FORMASI_SOURCE_URL)
    : await loadFromLocalFile();
  cachedAt = now;
  return cachedData;
}
