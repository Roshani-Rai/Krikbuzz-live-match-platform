import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverEntry = path.resolve(__dirname, '../server/src/index.js');

const ports = [3001, 3002];
const children = [];

function prefixStream(stream, label, target) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      target.write(`[${label}] ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer) target.write(`[${label}] ${buffer}\n`);
  });
}

for (const port of ports) {
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      INSTANCE_ID: `instance-${port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  prefixStream(child.stdout, String(port), process.stdout);
  prefixStream(child.stderr, String(port), process.stderr);
  child.on('exit', (code) => {
    console.log(`[${port}] exited with code ${code}`);
  });
  children.push(child);
}

function shutdown() {
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
