/** Executa SQL num Postgres real via psql (sem dependências npm). */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOST = process.env.PGHOST ?? '/tmp';
const PORT = process.env.PGPORT ?? '5433';
const USER = process.env.PGUSER ?? 'postgres';

const base = (db: string, user = USER) => ['-h', HOST, '-p', PORT, '-U', user, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1'];

export function run(db: string, sql: string, user?: string): string {
  return execFileSync('psql', [...base(db, user), '-At', '-f', '-'], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** Executa e devolve o erro do Postgres (ou null se não houve erro). */
export function tryRun(db: string, sql: string, user?: string): string | null {
  const r = spawnSync('psql', [...base(db, user), '-At', '-f', '-'], { input: sql, encoding: 'utf8' });
  return r.status === 0 ? null : r.stderr.trim();
}

export function freshDb(name: string): string {
  run('postgres', `DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name};`);
  for (const f of ['001_core.sql', '002_auth_investments.sql']) {
    run(name, readFileSync(fileURLToPath(new URL(`../migrations/${f}`, import.meta.url)), 'utf8'));
  }
  return name;
}

export function available(): boolean {
  return spawnSync('pg_isready', ['-h', HOST, '-p', PORT]).status === 0;
}
