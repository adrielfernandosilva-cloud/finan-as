/**
 * API HTTP (node:http, sem dependências).
 * Segurança: cookie de sessão HttpOnly + Secure + SameSite=Lax; ações que alteram exigem o
 * cabeçalho X-Prumo: 1 (bloqueia envio de formulário de outro site); corpo limitado a 256 KB.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Money, date, competenceOf, type Command, type LocalDate } from '../../domain/src/index.ts';
import { decode } from '../../domain/src/snapshot.ts';
import { asHttpError, AuthService, FinanceService, publicUser } from './service.ts';
import type { CdiStore } from '../../domain/src/index.ts';
import { cdiStatus } from '../../domain/src/index.ts';

type Handler = (ctx: Ctx) => Promise<unknown>;
interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  body: Record<string, any>;
  params: string[];
  token?: string;
  today: LocalDate;
}

const COOKIE = 'prumo_sid';
const MAX_BODY = 256 * 1024;

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error('Corpo grande demais'), { status: 413 });
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw Object.assign(new Error('JSON inválido'), { status: 400 });
  }
}

const money = (v: unknown, field: string) => {
  try {
    return Money.parse(String(v));
  } catch {
    throw Object.assign(new Error(`Valor inválido em ${field}`), { status: 400 });
  }
};
const day = (v: unknown) => date(String(v));

/** Data de hoje no fuso de São Paulo. */
export function todaySaoPaulo(now = new Date()): LocalDate {
  return date(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now));
}

export function buildServer(auth: AuthService, finance: FinanceService, cdi: CdiStore, opts: { secureCookie?: boolean; today?: () => LocalDate } = {}) {
  const setCookie = (res: ServerResponse, token: string, maxAge: number) =>
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${opts.secureCookie === false ? '' : '; Secure'}`);

  const me = (c: Ctx) => auth.authenticate(c.token);

  const routes: [string, RegExp, Handler][] = [
    // ----- conta -----
    ['POST', /^\/api\/auth\/signup$/, async (c) => {
      const r = await auth.signup({ name: c.body.name, email: c.body.email, password: c.body.password }, c.req.headers['user-agent']);
      setCookie(c.res, r.token, r.maxAgeSec);
      c.res.statusCode = 201;
      return { user: r.user };
    }],
    ['POST', /^\/api\/auth\/login$/, async (c) => {
      const r = await auth.login(c.body.email, c.body.password, c.req.headers['user-agent']);
      setCookie(c.res, r.token, r.maxAgeSec);
      return { user: r.user };
    }],
    ['POST', /^\/api\/auth\/logout$/, async (c) => {
      await auth.logout(c.token);
      setCookie(c.res, '', 0);
      return { ok: true };
    }],
    ['POST', /^\/api\/auth\/forgot$/, async (c) => {
      await auth.forgot(c.body.email);
      return { ok: true, message: 'Se houver uma conta com esse e-mail, enviamos um link para criar uma nova senha.' };
    }],
    ['POST', /^\/api\/auth\/reset$/, async (c) => {
      await auth.resetPassword(c.body.token, c.body.password);
      return { ok: true };
    }],
    ['GET', /^\/api\/me$/, async (c) => ({ user: publicUser(await me(c)) })],
    ['PATCH', /^\/api\/me$/, async (c) => ({ user: await auth.updateProfile(await me(c), c.body) })],
    ['POST', /^\/api\/me\/password$/, async (c) => {
      await auth.changePassword(await me(c), c.body.current, c.body.next, c.token);
      return { ok: true };
    }],
    ['POST', /^\/api\/me\/tutorial$/, async (c) => ({ user: await auth.setTutorial(await me(c), c.body) })],

    // ----- CDI (dado público) -----
    ['GET', /^\/api\/cdi$/, async (c) => {
      const { series, meta } = await cdi.load();
      return { status: cdiStatus(series, meta, c.today) };
    }],

    // ----- finanças do próprio usuário (household vem da sessão) -----
    ['GET', /^\/api\/overview$/, async (c) => finance.overview(await me(c), c.today)],
    ['POST', /^\/api\/ledger\/commands$/, async (c) => {
      const user = await me(c);
      const key = String(c.req.headers['idempotency-key'] ?? '');
      if (!/^[\w-]{8,100}$/.test(key)) throw Object.assign(new Error('Cabeçalho Idempotency-Key obrigatório'), { status: 400 });
      const cmd = decode(c.body.command) as Command;
      const { result, version } = await finance.mutate(user, c.body.version, ({ L }) => L.execute(cmd, { idempotencyKey: key, actor: user.id }));
      return { version, entries: result.entries.map((e) => e.id), replayed: result.replayed };
    }],
    ['GET', /^\/api\/investments$/, async (c) => {
      const { book, series, cdiMeta } = await finance.open(await me(c));
      const d = book.dashboard(c.today);
      return { cdi: cdiStatus(series, cdiMeta, c.today), dashboard: d, history: book.history('all', c.today) };
    }],
    ['POST', /^\/api\/investments$/, async (c) => {
      const b = c.body;
      const { result, version } = await finance.mutate(await me(c), b.version, ({ book }) => book.create({
        name: b.name, institution: b.institution, pct: String(b.pct), liquidity: b.liquidity === 'maturity' ? 'maturity' : 'daily',
        maturity: b.maturity ? day(b.maturity) : undefined, goalId: b.goalId || undefined, date: day(b.date), amount: money(b.amount, 'amount'),
        fromAccountId: b.fromAccountId || null,
      }, String(c.req.headers['idempotency-key'] ?? '') || undefined));
      c.res.statusCode = 201;
      return { investment: result, version };
    }],
    ['GET', /^\/api\/investments\/([\w-]+)$/, async (c) => {
      const { book } = await finance.open(await me(c));
      const id = c.params[0];
      const monthly = c.req.url?.match(/[?&]mensal=([\d.,]+)/)?.[1];
      return {
        investment: book.get(id), valuation: book.valuation(id, c.today),
        lots: book.lotsOf(id), redemptions: book.redemptionsOf(id),
        history: book.history([id], c.today),
        projection: book.projection([id], c.today, monthly ? { monthly: money(monthly, 'mensal') } : {}),
      };
    }],
    ['POST', /^\/api\/investments\/([\w-]+)\/contributions$/, async (c) => {
      const { result, version } = await finance.mutate(await me(c), c.body.version, ({ book }) =>
        book.contribute(c.params[0], { amount: money(c.body.amount, 'amount'), date: day(c.body.date), fromAccountId: c.body.fromAccountId }));
      return { lot: result, version };
    }],
    ['POST', /^\/api\/investments\/([\w-]+)\/redemptions\/preview$/, async (c) => {
      const { book } = await finance.open(await me(c));
      return book.previewRedemption(c.params[0], day(c.body.date), c.body.all ? 'all' : money(c.body.gross, 'gross'));
    }],
    ['POST', /^\/api\/investments\/([\w-]+)\/redemptions$/, async (c) => {
      const { result, version } = await finance.mutate(await me(c), c.body.version, ({ book }) =>
        book.redeem(c.params[0], { date: day(c.body.date), gross: c.body.all ? 'all' : money(c.body.gross, 'gross'), toAccountId: c.body.toAccountId, keepInGoal: !!c.body.keepInGoal }));
      return { redemption: result, version };
    }],
    ['GET', /^\/api\/goals\/([\w-]+)$/, async (c) => {
      const { book } = await finance.open(await me(c));
      return { progress: book.goalProgress(c.params[0], c.today), history: book.goalHistory(c.params[0], c.today), reserve: book.reserve(competenceOf(c.today), c.today) };
    }],
  ];

  return createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const path = (req.url ?? '/').split('?')[0];
    try {
      const route = routes.find(([m, re]) => m === req.method && re.test(path));
      if (!route) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Rota não encontrada' } }));
      }
      if (req.method !== 'GET' && req.headers['x-prumo'] !== '1') {
        res.statusCode = 403;
        return res.end(JSON.stringify({ error: { code: 'CSRF', message: 'Requisição recusada' } }));
      }
      const body = await readBody(req);
      const params = path.match(route[1])!.slice(1);
      const out = await route[2]({ req, res, body, params, token: readCookie(req, COOKIE), today: opts.today?.() ?? todaySaoPaulo() });
      res.end(JSON.stringify(out, (_k, v) => (v instanceof Money ? v.toDecimalString() : typeof v === 'bigint' ? v.toString() : v)));
    } catch (e) {
      const status = (e as { status?: number }).status;
      const err = status ? { status, code: 'BAD_REQUEST', message: (e as Error).message } : asHttpError(e);
      if (err.status === 500) console.error(e);
      res.statusCode = err.status;
      res.end(JSON.stringify({ error: { code: err.code, message: err.message } }));
    }
  });
}
