// Timestamped stage logger: console + logs/lab.log (append).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const logDir = path.join(root, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'lab.log');

export function ts() {
  return new Date().toISOString();
}

export function log(stage, message, extra = '') {
  const line = `${ts()} [${stage}] ${message}${extra ? ' ' + extra : ''}`;
  console.log(line);
  try {
    fs.appendFileSync(logFile, line + '\n');
  } catch {
    /* logging must never crash the lab */
  }
}

export function logError(stage, err) {
  const msg = err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : String(err);
  log(stage, `ERROR ${msg}`);
}
