import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const children = new Set();
let stopping = false;

function log(name, message) {
  console.log(`[${name}] ${message}`);
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  log('dev', 'Stopping app processes. Docker dependencies remain running.');
  const signal = (child, value) => {
    try {
      if (process.platform === 'win32') child.kill(value);
      else process.kill(-child.pid, value);
    } catch (error) {
      if (error.code !== 'ESRCH') console.error(error.message);
    }
  };
  // Each command has its own process group, including npm's nested children.
  // Keep the groups until exit so watch processes cannot outlive the launcher.
  for (const child of children) signal(child, 'SIGTERM');
  setTimeout(() => {
    for (const child of children) signal(child, 'SIGKILL');
    process.exit(code);
  }, 2000);
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

function command(name, executable, args, background = false) {
  return new Promise((resolve, reject) => {
    if (stopping) return resolve();
    const child = spawn(executable, args, {
      cwd, env: process.env, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    children.add(child);
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => log(name, line));
    }
    child.on('error', (error) => {
      children.delete(child);
      if (background) {
        console.error(`[${name}] Could not start: ${error.message}`);
        stop(1);
      }
      reject(error);
    });
    child.on('exit', (code, signal) => {
      if (stopping) return;
      if (background) {
        console.error(`[${name}] Stopped (${signal || code}). See its logs above.`);
        stop(code || 1);
      } else {
        children.delete(child);
        if (code === 0) resolve();
        else reject(new Error(`${name} failed (${signal || code}). See logs above.`));
      }
    });
    if (background) child.once('spawn', resolve);
  });
}

function listening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (ready) => { socket.destroy(); resolve(ready); };
    socket.setTimeout(600);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function waitForPorts(ports, timeout) {
  const deadline = Date.now() + timeout;
  while (!stopping && Date.now() < deadline) {
    if ((await Promise.all(ports.map(listening))).every(Boolean)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!stopping) throw new Error(`Timed out waiting for ports ${ports.join(', ')}. Check the logs above.`);
}

async function main() {
  const ports = [3000, 4001, 4002];
  const occupied = (await Promise.all(ports.map(async (port) => await listening(port) ? port : null))).filter(Boolean);
  if (occupied.length) {
    throw new Error(`App ports already in use: ${occupied.join(', ')}. Stop the earlier demo processes with Ctrl+C in their terminals, then retry. No existing process was stopped.`);
  }
  log('dev', 'Starting MongoDB, Redis and RabbitMQ. Docker Desktop must be running.');
  await command('docker', 'docker', ['compose', 'up', '-d']);
  await waitForPorts([27017, 6379, 5672], 90000);
  if (stopping) return;
  await command('shared', 'npm', ['run', 'build:shared']);
  for (const name of ['campaign-api', 'ad-delivery-api', 'worker', 'web']) {
    if (stopping) return;
    await command(name, 'npm', ['run', `dev:${name}`], true);
  }
  await waitForPorts(ports, 90000);
  if (stopping) return;
  log('dev', 'Storefront: http://localhost:3000/shop');
  log('dev', 'Campaign console: http://localhost:3000');
  log('dev', 'Search Studio: http://localhost:3000/studio');
  log('dev', 'Keep this terminal open. Ctrl+C stops all four app processes.');
}

main().catch((error) => {
  console.error(`[dev] ${error.message}`);
  stop(1);
});
