import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAge,
  passesAgeRule,
  locationScore,
  tokenize,
  preselectCandidates,
  combineScore,
  buildMatchingPrompt,
  parseMatchingResponse,
} from './matching.js';

test('computeAge menghitung usia dengan benar termasuk belum ulang tahun', () => {
  const now = new Date('2026-12-10T00:00:00');
  assert.equal(computeAge('1993-07-30', now), 33);
  assert.equal(computeAge('1993-12-15', now), 32); // belum ulang tahun tahun ini
});

test('passesAgeRule: tidak gugur jika syarat usia tidak dinyatakan', () => {
  assert.equal(passesAgeRule({ syarat: {} }, 40), true);
  assert.equal(passesAgeRule({ syarat: { usia_min: null, usia_max: null } }, 99), true);
});

test('passesAgeRule: gugur jika di luar rentang usia', () => {
  const f = { syarat: { usia_min: 18, usia_max: 35 } };
  assert.equal(passesAgeRule(f, 17), false);
  assert.equal(passesAgeRule(f, 36), false);
  assert.equal(passesAgeRule(f, 18), true);
  assert.equal(passesAgeRule(f, 35), true);
});

test('locationScore: provinsi sama = 100', () => {
  assert.equal(locationScore('Jawa Barat', 'Jawa Barat', false), 100);
});

test('locationScore: multi-provinsi yang mencakup domisili = 100', () => {
  assert.equal(locationScore('Multi-provinsi (DKI Jakarta, Jawa Barat)', 'Jawa Barat', false), 100);
});

test('locationScore: nasional dengan bersedia = 70, tanpa bersedia = 40', () => {
  assert.equal(locationScore('Nasional', 'Jawa Barat', true), 70);
  assert.equal(locationScore('Nasional', 'Jawa Barat', false), 40);
});

test('locationScore: provinsi lain = 50', () => {
  assert.equal(locationScore('Papua', 'Jawa Barat', false), 50);
});

test('tokenize membuang stopword dan kata pendek', () => {
  const tokens = tokenize('Analis Data yang Bekerja di Jakarta');
  assert.ok(!tokens.includes('yang'));
  assert.ok(!tokens.includes('di'));
  assert.ok(tokens.includes('analis'));
  assert.ok(tokens.includes('jakarta'));
});

test('preselectCandidates: menggugurkan berdasar usia & membatasi jumlah', () => {
  const formasiList = Array.from({ length: 50 }, (_, i) => ({
    id: `F${i}`,
    instansi_kode: 'kemenkeu',
    jabatan: i % 2 === 0 ? 'Analis Data' : 'Dokter Gigi',
    jurusan: i % 2 === 0 ? ['Statistika'] : ['Kedokteran Gigi'],
    jenjang: ['S-1'],
    lokasi_provinsi: i < 25 ? 'Jawa Barat' : 'Papua',
    kuota: 10,
    syarat: { usia_min: 18, usia_max: 35, syarat_khusus: [] },
  }));
  // tambahkan satu formasi yang pasti menggugurkan pelamar usia 40
  formasiList.push({ id: 'TUA', instansi_kode: 'x', jabatan: 'Khusus', jurusan: [], jenjang: [], lokasi_provinsi: 'Jawa Barat', kuota: 1, syarat: { usia_min: 18, usia_max: 30, syarat_khusus: [] } });

  const result = preselectCandidates(formasiList, { age: 40, domisili: 'Jawa Barat', bersediaNasional: false, cvText: 'Pengalaman sebagai Analis Data di BPS' }, 10);

  assert.ok(result.length <= 10);
  assert.ok(!result.some(r => r.formasi.id === 'TUA'), 'formasi dengan syarat usia maks 30 harus gugur untuk pelamar usia 40');
  // jabatan sejenis (nama sama + instansi sama) harus tergabung jadi satu entri grup
  const analisEntries = result.filter(r => r.formasi.jabatan === 'Analis Data');
  assert.ok(analisEntries.length <= 1, 'jabatan identik dalam satu instansi harus dikelompokkan');
});

test('combineScore: bobot pengalaman 55% + keahlian 25% + lokasi 20%', () => {
  assert.equal(combineScore({ pengalaman: 100, keahlian: 100, lokasi: 100 }), 100);
  assert.equal(combineScore({ pengalaman: 0, keahlian: 0, lokasi: 100 }), 20);
  assert.equal(combineScore({ pengalaman: 80, keahlian: 60, lokasi: 50 }), Math.round(80 * 0.55 + 60 * 0.25 + 50 * 0.2));
});

test('combineScore: nilai pengalaman/keahlian yang hilang dianggap 0, bukan error', () => {
  assert.equal(combineScore({ pengalaman: undefined, keahlian: undefined, lokasi: 100 }), 20);
});

test('buildMatchingPrompt menyertakan seluruh kandidat berdasar idx', () => {
  const candidates = [
    { formasi: { jabatan: 'Analis Data', instansi_nama: 'Kemenkeu', jenjang: ['S-1'], jurusan: ['Statistika'], syarat: { syarat_khusus: [] } }, lokasi: 100 },
  ];
  const prompt = buildMatchingPrompt('CV contoh', candidates);
  assert.ok(prompt.includes('Analis Data'));
  assert.ok(prompt.includes('"idx": 0') || prompt.includes('idx'));
});

test('parseMatchingResponse menggabungkan skor AI dengan skor lokasi & mengurutkan', () => {
  const candidates = [
    { formasi: { id: 'A', jabatan: 'Analis Data' }, lokasi: 100, kuotaTotal: 5 },
    { formasi: { id: 'B', jabatan: 'Dokter Gigi' }, lokasi: 50, kuotaTotal: 20 },
  ];
  const raw = JSON.stringify({
    hasil: [
      { idx: 0, pengalaman: 80, keahlian: 70, alasan: 'cocok' },
      { idx: 1, pengalaman: 20, keahlian: 10, alasan: 'kurang cocok' },
    ],
  });
  const result = parseMatchingResponse(raw, candidates);
  assert.equal(result[0].formasi.id, 'A'); // skor akhir A harus lebih tinggi
  assert.equal(result.length, 2);
  assert.equal(result[0].skor.akhir, combineScore({ pengalaman: 80, keahlian: 70, lokasi: 100 }));
});

test('parseMatchingResponse tetap jalan walau Gemini bungkus markdown code fence', () => {
  const candidates = [{ formasi: { id: 'A' }, lokasi: 80, kuotaTotal: 1 }];
  const raw = '```json\n' + JSON.stringify({ hasil: [{ idx: 0, pengalaman: 50, keahlian: 50, alasan: '' }] }) + '\n```';
  const result = parseMatchingResponse(raw, candidates);
  assert.equal(result.length, 1);
});

test('parseMatchingResponse: kandidat tanpa entri hasil dari AI tetap diberi skor 0 (bukan crash)', () => {
  const candidates = [{ formasi: { id: 'A' }, lokasi: 80, kuotaTotal: 1 }];
  const raw = JSON.stringify({ hasil: [] });
  const result = parseMatchingResponse(raw, candidates);
  assert.equal(result[0].skor.pengalaman, 0);
  assert.equal(result[0].skor.keahlian, 0);
});
