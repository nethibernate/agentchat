// Start backend and web dev server together (works on Windows cmd, unlike `a & b`).
import { spawn } from 'node:child_process';

const run = (ws, color) => {
  const p = spawn('npm', ['run', 'dev', '--workspace', ws], { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `\x1b[${color}m[${ws.split('/')[1]}]\x1b[0m `;
  const out = d => process.stdout.write(String(d).split(/\r?\n/).filter(Boolean).map(l => tag + l + '\n').join(''));
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  return p;
};

const procs = [run('@agentchat/server', 36), run('@agentchat/web', 35)];
const stop = () => { for (const p of procs) p.kill(); process.exit(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs) p.on('exit', code => { if (code) { console.error(`dev process exited with ${code}`); stop(); } });
