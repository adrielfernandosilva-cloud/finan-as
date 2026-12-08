/**
 * Armazenamento do servidor por trás de interfaces: memória (testes), arquivo JSON
 * (instalação simples) ou Postgres (tabelas de db/migrations, com RLS).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CdiSeries, type CdiRun, type CdiStore, type CdiSyncMeta } from '../../domain/src/index.ts';

export interface UserRow {
  id: string;
  householdId: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
  tutorialDoneAt?: string;
  tipsSeen: string[];
}

export interface SessionRow {
  tokenHash: string; // hex
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent?: string;
}

export interface ResetRow {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  usedAt?: number;
}

export interface AuthStore {
  userByEmail(email: string): Promise<UserRow | undefined>;
  userById(id: string): Promise<UserRow | undefined>;
  insertUser(u: UserRow): Promise<void>;
  updateUser(u: UserRow): Promise<void>;
  insertSession(s: SessionRow): Promise<void>;
  session(tokenHash: string): Promise<SessionRow | undefined>;
  touchSession(tokenHash: string, lastSeenAt: number, expiresAt: number): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteSessionsOf(userId: string, except?: string): Promise<number>;
  insertReset(r: ResetRow): Promise<void>;
  reset(tokenHash: string): Promise<ResetRow | undefined>;
  markResetUsed(tokenHash: string, at: number): Promise<void>;
  recordAttempt(email: string, at: number, ok: boolean): Promise<void>;
  failuresSince(email: string, since: number): Promise<number>;
}

/** Dados financeiros de cada usuário (household): fotografia do motor + versão. */
export interface FinanceStore {
  load(householdId: string): Promise<{ version: number; data: unknown } | undefined>;
  /** Grava se a versão atual for `expected`; senão, recusa (outra aba/dispositivo gravou antes). */
  save(householdId: string, data: unknown, expected: number): Promise<number>;
}

export class VersionConflict extends Error {
  override name = 'VersionConflict';
}

export class MemoryAuthStore implements AuthStore {
  users = new Map<string, UserRow>();
  sessions = new Map<string, SessionRow>();
  resets = new Map<string, ResetRow>();
  attempts: { email: string; at: number; ok: boolean }[] = [];
  async userByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email);
  }
  async userById(id: string) {
    return this.users.get(id);
  }
  async insertUser(u: UserRow) {
    if (await this.userByEmail(u.email)) throw new Error('EMAIL_TAKEN');
    this.users.set(u.id, { ...u });
  }
  async updateUser(u: UserRow) {
    const clash = await this.userByEmail(u.email);
    if (clash && clash.id !== u.id) throw new Error('EMAIL_TAKEN');
    this.users.set(u.id, { ...u });
  }
  async insertSession(s: SessionRow) {
    this.sessions.set(s.tokenHash, { ...s });
  }
  async session(h: string) {
    const s = this.sessions.get(h);
    return s && { ...s };
  }
  async touchSession(h: string, lastSeenAt: number, expiresAt: number) {
    const s = this.sessions.get(h);
    if (s) Object.assign(s, { lastSeenAt, expiresAt });
  }
  async deleteSession(h: string) {
    this.sessions.delete(h);
  }
  async deleteSessionsOf(userId: string, except?: string) {
    let n = 0;
    for (const [h, s] of this.sessions) if (s.userId === userId && h !== except) {
      this.sessions.delete(h);
      n++;
    }
    return n;
  }
  async insertReset(r: ResetRow) {
    this.resets.set(r.tokenHash, { ...r });
  }
  async reset(h: string) {
    const r = this.resets.get(h);
    return r && { ...r };
  }
  async markResetUsed(h: string, at: number) {
    const r = this.resets.get(h);
    if (r) r.usedAt = at;
  }
  async recordAttempt(email: string, at: number, ok: boolean) {
    this.attempts.push({ email, at, ok });
    if (this.attempts.length > 10000) this.attempts.splice(0, 5000);
  }
  async failuresSince(email: string, since: number) {
    let n = 0;
    for (let i = this.attempts.length - 1; i >= 0; i--) {
      const a = this.attempts[i];
      if (a.at < since) break;
      if (a.email !== email) continue;
      if (a.ok) break; // um login bom zera a contagem
      n++;
    }
    return n;
  }
}

export class MemoryFinanceStore implements FinanceStore {
  rows = new Map<string, { version: number; data: string }>();
  async load(h: string) {
    const r = this.rows.get(h);
    return r && { version: r.version, data: JSON.parse(r.data) };
  }
  async save(h: string, data: unknown, expected: number) {
    const cur = this.rows.get(h)?.version ?? 0;
    if (cur !== expected) throw new VersionConflict(`Versão ${cur}, esperada ${expected}`);
    this.rows.set(h, { version: cur + 1, data: JSON.stringify(data) });
    return cur + 1;
  }
}

/** Grava JSON de forma atômica (arquivo temporário + rename). */
async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value));
  await rename(tmp, path);
}

/** Série do CDI num arquivo: trechos compactos + situação da última busca. */
export class FileCdiStore implements CdiStore {
  constructor(readonly path: string) {}
  async load() {
    try {
      const j = JSON.parse(await readFile(this.path, 'utf8')) as { runs: CdiRun[]; meta: CdiSyncMeta };
      return { series: CdiSeries.fromRuns(j.runs), meta: j.meta };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { series: CdiSeries.empty(), meta: { source: '' } };
      throw e;
    }
  }
  async save(series: CdiSeries, meta: CdiSyncMeta) {
    await writeJson(this.path, { runs: series.toRuns(), meta });
  }
}

/** Um arquivo JSON por usuário (household), com versão para não sobrescrever em silêncio. */
export class FileFinanceStore implements FinanceStore {
  constructor(readonly dir: string) {}
  private path(h: string) {
    if (!/^[0-9a-f-]{36}$/.test(h)) throw new Error('household inválido');
    return `${this.dir}/${h}.json`;
  }
  async load(h: string) {
    try {
      return JSON.parse(await readFile(this.path(h), 'utf8')) as { version: number; data: unknown };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }
  async save(h: string, data: unknown, expected: number) {
    const cur = (await this.load(h))?.version ?? 0;
    if (cur !== expected) throw new VersionConflict(`Versão ${cur}, esperada ${expected}`);
    await writeJson(this.path(h), { version: cur + 1, data });
    return cur + 1;
  }
}

/** Usuários, sessões e recuperações num arquivo (instalação simples; produção: Postgres). */
export class FileAuthStore extends MemoryAuthStore {
  private loaded = false;
  constructor(readonly path: string) {
    super();
  }
  private async ensure() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const j = JSON.parse(await readFile(this.path, 'utf8'));
      this.users = new Map(j.users);
      this.sessions = new Map(j.sessions);
      this.resets = new Map(j.resets);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  private persist() {
    return writeJson(this.path, { users: [...this.users], sessions: [...this.sessions], resets: [...this.resets] });
  }
  override async userByEmail(e: string) { await this.ensure(); return super.userByEmail(e); }
  override async userById(id: string) { await this.ensure(); return super.userById(id); }
  override async insertUser(u: UserRow) { await this.ensure(); await super.insertUser(u); await this.persist(); }
  override async updateUser(u: UserRow) { await this.ensure(); await super.updateUser(u); await this.persist(); }
  override async insertSession(s: SessionRow) { await this.ensure(); await super.insertSession(s); await this.persist(); }
  override async session(h: string) { await this.ensure(); return super.session(h); }
  override async touchSession(h: string, a: number, b: number) { await this.ensure(); await super.touchSession(h, a, b); await this.persist(); }
  override async deleteSession(h: string) { await this.ensure(); await super.deleteSession(h); await this.persist(); }
  override async deleteSessionsOf(u: string, ex?: string) { await this.ensure(); const n = await super.deleteSessionsOf(u, ex); await this.persist(); return n; }
  override async insertReset(r: ResetRow) { await this.ensure(); await super.insertReset(r); await this.persist(); }
  override async reset(h: string) { await this.ensure(); return super.reset(h); }
  override async markResetUsed(h: string, at: number) { await this.ensure(); await super.markResetUsed(h, at); await this.persist(); }
}
