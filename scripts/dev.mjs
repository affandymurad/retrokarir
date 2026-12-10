// Menjalankan backend (port 3001) dan frontend (port 3000) sekaligus: `npm run dev`
import { spawn } from 'node:child_process';

const procs = [['backend', 'run dev', 'backend'], ['frontend', 'run dev:web', '.']].map(([name, args, dir]) => {
  const p = spawn('npm', args.split(' '), { cwd: dir, stdio: 'inherit', shell: true });
  p.on('exit', (code) => {
    if (code) console.error(`[${name}] berhenti (kode ${code})`);
    stop();
  });
  return p;
});

function stop() {
  for (const p of procs) {
    if (p.exitCode === null) {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', p.pid, '/t', '/f'], { stdio: 'ignore' });
      else p.kill();
    }
  }
}
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });
