import React from 'react';
import styles from './LandingPage.module.css';

const STEPS = [
  { icon: '📄', title: 'Upload CV', text: 'Unggah CV dan isi data singkat.' },
  { icon: '🤖', title: 'Dianalisis AI', text: 'Skill, kekuatan, dan celahmu dibaca.' },
  { icon: '🗺️', title: 'Dapat peta karier', text: 'Saran perbaikan CV dan langkah belajar 6–12 bulan.' },
];

const STATS = [
  { num: '39%', label: 'skill kerja akan berubah pada 2030' },
  { num: '6%', label: 'pekerja RI punya skill digital lanjutan' },
  { num: '3,88 jt', label: 'green jobs diproyeksikan pada 2026' },
];

const TRENDS = [
  { icon: '🧠', title: 'Skill cepat berubah', text: 'Belajar sekali tidak lagi cukup. Skill yang dicari: berpikir analitis, melek AI, dan adaptif.' },
  { icon: '🤖', title: 'AI membantu yang siap', text: 'AI menaikkan produktivitas rata-rata 14%. Yang tertinggal adalah yang tidak mau memakainya.' },
  { icon: '🏪', title: 'Kerja informal juga dihitung', text: 'UMKM, freelance, dan usaha keluarga adalah bukti skill yang nyata. Kami bantu menuliskannya.' },
  { icon: '📍', title: 'Peluang beda tiap daerah', text: 'Analisis disesuaikan dengan industri lokalmu, tidak hanya Jakarta.' },
];

export default function LandingPage({ onStart }) {
  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.badge}>✦ Analisis CV berbasis AI · Gratis</div>
        <h1 className={styles.heroTitle}>
          Seberapa kuat CV kamu<br />
          <span className={styles.heroAccent}>sebelum melamar kerja?</span>
        </h1>
        <p className={styles.heroSub}>
          Dapatkan laporan karier dalam hitungan menit: skill yang sudah kuat, yang perlu ditambah, dan langkah selanjutnya.
        </p>
        <button className={styles.ctaBtn} onClick={onStart}>Analisis CV Gratis →</button>
        <p className={styles.heroNote}>🔒 CV tidak disimpan di server kami</p>
      </section>

      <section className={styles.section}>
        <h2 className={styles.h2}>Cara kerjanya</h2>
        <div className={styles.steps}>
          {STEPS.map((s, i) => (
            <div className={styles.card} key={i}>
              <span className={styles.icon}>{s.icon}</span>
              <h3 className={styles.h3}>{i + 1}. {s.title}</h3>
              <p className={styles.text}>{s.text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <h2 className={styles.h2}>Kenapa ini penting</h2>
        <div className={styles.stats}>
          {STATS.map((s, i) => (
            <div className={styles.stat} key={i}>
              <span className={styles.statNum}>{s.num}</span>
              <span className={styles.statLabel}>{s.label}</span>
            </div>
          ))}
        </div>
        <div className={styles.trends}>
          {TRENDS.map((t, i) => (
            <div className={styles.card} key={i}>
              <span className={styles.icon}>{t.icon}</span>
              <h3 className={styles.h3}>{t.title}</h3>
              <p className={styles.text}>{t.text}</p>
            </div>
          ))}
        </div>
        <p className={styles.source}>Sumber: WEF Future of Jobs 2025, Kemenaker, Stanford/MIT.</p>
      </section>

      <section className={styles.privacy}>
        <span className={styles.icon}>🔒</span>
        <p className={styles.text}>
          <strong>Privasi aman.</strong> Teks CV diproses sementara untuk analisis oleh Google Gemini (terenkripsi HTTPS), lalu dibuang. Tanpa penyimpanan, tanpa iklan.
        </p>
      </section>

      <section className={styles.cta}>
        <h2 className={styles.h2}>Siap tahu posisi kariermu?</h2>
        <button className={styles.ctaBtn} onClick={onStart}>Mulai Analisis →</button>
      </section>
    </div>
  );
}
