/**
 * Regras de conta e acesso aos dados financeiros de cada usuário.
 * Cada usuário tem o seu household: nenhuma consulta recebe o id de outro de fora;
 * o household vem sempre da sessão validada.
 */
import { randomUUID } from 'node:crypto';
import {
  CdiSeries, DomainError, FinancialLedger, InvestmentBook, Planner, cdiStatus, competenceOf, Money,
  type CdiStore, type LocalDate,
} from '../../domain/src/index.ts';
import { dummyHash, hashPassword, newToken, normalizeEmail, passwordProblem, sha256, validEmail, verifyPassword } from './auth.ts';
import type { AuthStore, FinanceStore, UserRow } from './store.ts';

export class AuthError extends Error {
  override name = 'AuthError';
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** Guarda as mensagens (testes e desenvolvimento). */
export class OutboxMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(to: string, subject: string, text: string) {
    this.sent.push({ to, subject, text });
  }
}

export const SESSION_IDLE_MS = 30 * 864e5; // 30 dias sem usar
export const SESSION_MAX_MS = 180 * 864e5; // 180 dias no máximo
export const RESET_MS = 60 * 60e3; // 1 hora
export const LOCKOUT = { failures: 5, windowMs: 15 * 60e3 };

const hex = (b: Buffer) => b.toString('hex');
export const publicUser = (u: UserRow) => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt, tutorialDone: !!u.tutorialDoneAt, tipsSeen: u.tipsSeen });

export class AuthService {
  constructor(
    private readonly store: AuthStore,
    private readonly finance: FinanceStore,
    private readonly mailer: Mailer,
    private readonly opts: { appUrl: string; now?: () => number } = { appUrl: 'http://localhost:8080' },
  ) {}

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /** Cria a conta com dados financeiros VAZIOS (nada de exemplo, nada de outra pessoa). */
  async signup(input: { name: string; email: string; password: string }, ua?: string) {
    const name = (input.name ?? '').trim().replace(/\s+/g, ' ');
    const email = normalizeEmail(input.email);
    if (!name) throw new AuthError('NAME_REQUIRED', 'Informe seu nome');
    if (name.length > 80) throw new AuthError('NAME_LONG', 'Nome longo demais');
    if (!validEmail(email)) throw new AuthError('EMAIL_INVALID', 'E-mail inválido');
    const problem = passwordProblem(input.password, email);
    if (problem) throw new AuthError('WEAK_PASSWORD', problem);
    if (await this.store.userByEmail(email)) throw new AuthError('EMAIL_TAKEN', 'Já existe uma conta com este e-mail. Entre ou recupere a senha.', 409);
    const L = new FinancialLedger('BRL', randomUUID());
    const at = new Date(this.now()).toISOString();
    const user: UserRow = { id: randomUUID(), householdId: L.householdId, email, name, passwordHash: await hashPassword(input.password), createdAt: at, updatedAt: at, tipsSeen: [] };
    await this.finance.save(L.householdId, { ledger: L.toSnapshot(), book: new InvestmentBook(L).toSnapshot(), settings: {} }, 0);
    await this.store.insertUser(user);
    return { user: publicUser(user), ...(await this.openSession(user, ua)) };
  }

  async login(emailIn: string, password: string, ua?: string) {
    const email = normalizeEmail(emailIn);
    const since = this.now() - LOCKOUT.windowMs;
    if ((await this.store.failuresSince(email, since)) >= LOCKOUT.failures) {
      throw new AuthError('LOCKED', 'Muitas tentativas. Aguarde 15 minutos ou recupere a senha.', 429);
    }
    const user = await this.store.userByEmail(email);
    const check = await verifyPassword(String(password ?? ''), user?.passwordHash ?? (await dummyHash()));
    await this.store.recordAttempt(email, this.now(), !!user && check.ok);
    if (!user || !check.ok) throw new AuthError('BAD_CREDENTIALS', 'E-mail ou senha incorretos', 401);
    if (check.needsRehash) await this.store.updateUser({ ...user, passwordHash: await hashPassword(password) });
    return { user: publicUser(user), ...(await this.openSession(user, ua)) };
  }

  private async openSession(user: UserRow, ua?: string) {
    const { token, hash } = newToken();
    const now = this.now();
    await this.store.insertSession({ tokenHash: hex(hash), userId: user.id, createdAt: now, lastSeenAt: now, expiresAt: now + SESSION_IDLE_MS, userAgent: ua?.slice(0, 200) });
    return { token, maxAgeSec: SESSION_IDLE_MS / 1000 };
  }

  /** Valida o token e renova o prazo (sessão deslizante, com teto absoluto). */
  async authenticate(token: string | undefined): Promise<UserRow> {
    if (!token) throw new AuthError('NO_SESSION', 'Entre na sua conta', 401);
    const h = hex(sha256(token));
    const s = await this.store.session(h);
    const now = this.now();
    if (!s || s.expiresAt <= now || now - s.createdAt > SESSION_MAX_MS) {
      if (s) await this.store.deleteSession(h);
      throw new AuthError('NO_SESSION', 'Sessão expirada. Entre novamente.', 401);
    }
    const user = await this.store.userById(s.userId);
    if (!user) throw new AuthError('NO_SESSION', 'Conta não encontrada', 401);
    if (now - s.lastSeenAt > 60e3) await this.store.touchSession(h, now, Math.min(now + SESSION_IDLE_MS, s.createdAt + SESSION_MAX_MS));
    return user;
  }

  async logout(token: string | undefined) {
    if (token) await this.store.deleteSession(hex(sha256(token)));
  }

  /** Sempre responde igual, exista ou não a conta (não revela quem é cliente). */
  async forgot(emailIn: string) {
    const email = normalizeEmail(emailIn);
    const user = validEmail(email) ? await this.store.userByEmail(email) : undefined;
    if (!user) return;
    const { token, hash } = newToken();
    await this.store.insertReset({ tokenHash: hex(hash), userId: user.id, expiresAt: this.now() + RESET_MS });
    const link = `${this.opts.appUrl}/#redefinir-${token}`;
    await this.mailer.send(user.email, 'Redefinir sua senha do Prumo',
      `Olá, ${user.name}.\n\nPara criar uma nova senha, abra este link em até 1 hora:\n${link}\n\nSe não foi você, ignore este e-mail: sua senha continua a mesma.`);
  }

  async resetPassword(token: string, password: string) {
    const h = hex(sha256(String(token ?? '')));
    const r = await this.store.reset(h);
    if (!r || r.usedAt || r.expiresAt <= this.now()) throw new AuthError('RESET_INVALID', 'Link inválido ou expirado. Peça outro.', 400);
    const user = await this.store.userById(r.userId);
    if (!user) throw new AuthError('RESET_INVALID', 'Link inválido ou expirado. Peça outro.', 400);
    const problem = passwordProblem(password, user.email);
    if (problem) throw new AuthError('WEAK_PASSWORD', problem);
    await this.store.markResetUsed(h, this.now());
    await this.store.updateUser({ ...user, passwordHash: await hashPassword(password), updatedAt: new Date(this.now()).toISOString() });
    await this.store.deleteSessionsOf(user.id); // sai de todos os aparelhos
  }

  async changePassword(user: UserRow, current: string, next: string, keepToken?: string) {
    if (!(await verifyPassword(String(current ?? ''), user.passwordHash)).ok) throw new AuthError('BAD_PASSWORD', 'Senha atual incorreta', 403);
    const problem = passwordProblem(next, user.email);
    if (problem) throw new AuthError('WEAK_PASSWORD', problem);
    await this.store.updateUser({ ...user, passwordHash: await hashPassword(next), updatedAt: new Date(this.now()).toISOString() });
    // Outros aparelhos saem; este continua.
    await this.store.deleteSessionsOf(user.id, keepToken ? hex(sha256(keepToken)) : undefined);
  }

  /** Nome muda direto; e-mail exige a senha atual. */
  async updateProfile(user: UserRow, patch: { name?: string; email?: string; currentPassword?: string }) {
    const next = { ...user };
    if (patch.name !== undefined) {
      const n = patch.name.trim().replace(/\s+/g, ' ');
      if (!n || n.length > 80) throw new AuthError('NAME_REQUIRED', 'Informe seu nome');
      next.name = n;
    }
    if (patch.email !== undefined && normalizeEmail(patch.email) !== user.email) {
      const e = normalizeEmail(patch.email);
      if (!validEmail(e)) throw new AuthError('EMAIL_INVALID', 'E-mail inválido');
      if (!(await verifyPassword(String(patch.currentPassword ?? ''), user.passwordHash)).ok) throw new AuthError('BAD_PASSWORD', 'Confirme com a senha atual para trocar o e-mail', 403);
      if (await this.store.userByEmail(e)) throw new AuthError('EMAIL_TAKEN', 'Este e-mail já está em uso', 409);
      next.email = e;
    }
    next.updatedAt = new Date(this.now()).toISOString();
    await this.store.updateUser(next);
    return publicUser(next);
  }

  async setTutorial(user: UserRow, patch: { done?: boolean; tip?: string; resetTips?: boolean }) {
    const next = { ...user, tipsSeen: [...user.tipsSeen] };
    if (patch.done !== undefined) next.tutorialDoneAt = patch.done ? new Date(this.now()).toISOString() : undefined;
    if (patch.tip && /^[a-z-]{1,30}$/.test(patch.tip) && !next.tipsSeen.includes(patch.tip)) next.tipsSeen.push(patch.tip);
    if (patch.resetTips) next.tipsSeen = [];
    await this.store.updateUser(next);
    return publicUser(next);
  }
}

/**
 * Dados financeiros do usuário: carrega a fotografia do SEU household, aplica a operação
 * no motor (todas as regras e cálculos no servidor) e grava com controle de versão.
 */
export class FinanceService {
  constructor(private readonly store: FinanceStore, private readonly cdi: CdiStore) {}

  async open(user: UserRow) {
    const row = await this.store.load(user.householdId);
    if (!row) throw new AuthError('NO_DATA', 'Dados não encontrados', 404);
    const d = row.data as { ledger: Parameters<typeof FinancialLedger.fromSnapshot>[0]; book: unknown; settings?: Record<string, string> };
    const L = FinancialLedger.fromSnapshot(d.ledger);
    if (L.householdId !== user.householdId) throw new AuthError('FORBIDDEN', 'Acesso negado', 403); // defesa extra
    const { series, meta } = await this.cdi.load();
    const book = InvestmentBook.fromSnapshot(L, d.book, series);
    return { L, book, settings: d.settings ?? {}, version: row.version, cdiMeta: meta, series };
  }

  /** Executa uma alteração e grava; se outro aparelho gravou antes, recusa (409) para recarregar. */
  async mutate<T>(user: UserRow, expectedVersion: number | undefined, fn: (ctx: Awaited<ReturnType<FinanceService['open']>>) => T) {
    const ctx = await this.open(user);
    if (expectedVersion !== undefined && expectedVersion !== ctx.version) {
      throw new AuthError('VERSION', 'Seus dados mudaram em outro aparelho. Recarregue.', 409);
    }
    const result = fn(ctx);
    const version = await this.store.save(user.householdId, { ledger: ctx.L.toSnapshot(), book: ctx.book.toSnapshot(), settings: ctx.settings }, ctx.version);
    return { result, version };
  }

  async overview(user: UserRow, today: LocalDate) {
    const { L, book, settings, version, cdiMeta, series } = await this.open(user);
    const planner = new Planner(L, {
      savingsGoal: settings.savingsGoal ? Money.parse(settings.savingsGoal) : Money.zero(),
      minBalance: settings.minBalance ? Money.parse(settings.minBalance) : Money.zero(),
      reserve: (m, b) => book.reserve(m, b),
    });
    const status = cdiStatus(series, cdiMeta, today);
    const dash = book.dashboard(today);
    return {
      version,
      available: L.consolidatedBalance(undefined, { onlyAvailable: true }).toDecimalString(),
      netWorth: L.netWorth().netWorth.add(dash.yield).toDecimalString(),
      today: planner.limitFor(today).limit.toDecimalString(),
      month: (() => {
        const s = planner.summary(competenceOf(today), today);
        return { income: s.income.toDecimalString(), expense: s.expense.toDecimalString(), rate: s.rate, reservePending: s.reserve?.pending.toDecimalString() ?? '0.00' };
      })(),
      investments: { count: dash.count, principal: dash.principal.toDecimalString(), gross: dash.gross.toDecimalString(), net: dash.net.toDecimalString(), monthYield: dash.monthYield.toDecimalString(), accruedThrough: dash.accruedThrough },
      cdi: status,
    };
  }
}

export function asHttpError(e: unknown): { status: number; code: string; message: string } {
  if (e instanceof AuthError) return { status: e.status, code: e.code, message: e.message };
  if (e instanceof DomainError) return { status: 422, code: e.code, message: e.message };
  return { status: 500, code: 'INTERNAL', message: 'Erro interno' };
}

export { CdiSeries };
