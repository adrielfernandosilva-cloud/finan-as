/** Servidor: cadastro, login, sessão, recuperação, isolamento entre usuários, CDI e investimentos via API. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { CdiSeries, MemoryCdiStore, date, isBusinessDay, nextBusinessDayAfter, type CdiPoint } from '../../domain/src/index.ts';
import { encode } from '../../domain/src/snapshot.ts';
import { Money } from '../../domain/src/money.ts';
import { hashPassword, passwordProblem, verifyPassword, SCRYPT } from '../src/auth.ts';
import { buildServer } from '../src/http.ts';
import { AuthService, FinanceService, OutboxMailer, LOCKOUT } from '../src/service.ts';
import { MemoryAuthStore, MemoryFinanceStore } from '../src/store.ts';
import { shouldSync, runCdiJob } from '../src/cdi-job.ts';

const pts: CdiPoint[] = [];
for (let d = date('2026-01-02'); d <= '2026-12-03'; d = nextBusinessDayAfter(d)) if (isBusinessDay(d)) pts.push({ date: d, aa: '13.65' });

const authStore = new MemoryAuthStore();
const finStore = new MemoryFinanceStore();
const cdi = new MemoryCdiStore(CdiSeries.fromPoints(pts), { source: 'BCB', fetchedAt: '2026-12-04T12:00:00Z' });
const mail = new OutboxMailer();
let clock = Date.parse('2026-12-04T15:00:00Z');
const auth = new AuthService(authStore, finStore, mail, { appUrl: 'https://prumo.test', now: () => clock });
const server = buildServer(auth, new FinanceService(finStore, cdi), cdi, { secureCookie: false, today: () => date('2026-12-04') });
let base = '';

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

/** Cliente com cookie próprio (como um navegador). */
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', 'x-prumo': '1', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0].endsWith('=') ? '' : sc.split(';')[0];
    return { status: res.status, body: (await res.json()) as any, setCookie: sc };
  };
}

test('senha: scrypt com sal, nunca em texto; regras mínimas', async () => {
  const h = await hashPassword('minhaSenha1');
  assert.match(h, new RegExp(`^scrypt\\$${SCRYPT.N}\\$8\\$1\\$`));
  assert.ok(!h.includes('minhaSenha1'));
  assert.notEqual(h, await hashPassword('minhaSenha1')); // sal diferente
  assert.equal((await verifyPassword('minhaSenha1', h)).ok, true);
  assert.equal((await verifyPassword('minhaSenha2', h)).ok, false);
  assert.ok(passwordProblem('curta1'));
  assert.ok(passwordProblem('somenteletras'));
  assert.equal(passwordProblem('boa senha 2026'), null);
});

test('cadastro: conta começa zerada; cookie de sessão seguro; senha guardada só como hash', async () => {
  const ana = client();
  const r = await ana('POST', '/api/auth/signup', { name: 'Ana', email: 'Ana@Email.com', password: 'casaPropria1' });
  assert.equal(r.status, 201);
  assert.match(r.setCookie!, /HttpOnly/);
  assert.match(r.setCookie!, /SameSite=Lax/);
  assert.equal(r.body.user.email, 'ana@email.com');
  assert.equal(r.body.user.tutorialDone, false);
  const stored = [...authStore.users.values()].find((u) => u.email === 'ana@email.com')!;
  assert.ok(stored.passwordHash.startsWith('scrypt$') && !stored.passwordHash.includes('casaPropria1'));
  const ov = await ana('GET', '/api/overview');
  assert.equal(ov.status, 200);
  assert.equal(ov.body.available, '0.00');
  assert.equal(ov.body.netWorth, '0.00');
  assert.equal(ov.body.investments.count, 0);
  assert.equal(ov.body.month.income, '0.00');
  const dup = await client()('POST', '/api/auth/signup', { name: 'Outra', email: 'ana@email.com', password: 'outraSenha9' });
  assert.equal(dup.status, 409);
});

test('login, sessão persistente, sair; erros não revelam se o e-mail existe', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Bia', email: 'bia@email.com', password: 'senhaForte1' });
  assert.equal((await c('GET', '/api/me')).status, 200);
  await c('POST', '/api/auth/logout');
  assert.equal((await c('GET', '/api/me')).status, 401);
  const wrong = await c('POST', '/api/auth/login', { email: 'bia@email.com', password: 'errada123' });
  const ghost = await c('POST', '/api/auth/login', { email: 'ninguem@email.com', password: 'errada123' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, ghost.body);
  const ok = await c('POST', '/api/auth/login', { email: 'BIA@email.com ', password: 'senhaForte1' });
  assert.equal(ok.status, 200);
  // Sessão continua válida dias depois (deslizante) e expira após 30 dias sem uso.
  clock += 10 * 864e5;
  assert.equal((await c('GET', '/api/me')).status, 200);
  clock += 31 * 864e5;
  assert.equal((await c('GET', '/api/me')).status, 401);
  clock = Date.parse('2026-12-04T15:00:00Z');
});

test('bloqueio após tentativas erradas', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Caio', email: 'caio@email.com', password: 'senhaForte1' });
  for (let i = 0; i < LOCKOUT.failures; i++) await c('POST', '/api/auth/login', { email: 'caio@email.com', password: 'chute1234' });
  const locked = await c('POST', '/api/auth/login', { email: 'caio@email.com', password: 'senhaForte1' });
  assert.equal(locked.status, 429);
  clock += LOCKOUT.windowMs + 1000;
  assert.equal((await c('POST', '/api/auth/login', { email: 'caio@email.com', password: 'senhaForte1' })).status, 200);
  clock = Date.parse('2026-12-04T15:00:00Z');
});

test('recuperar senha: link de uso único que expira; derruba as sessões antigas', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Davi', email: 'davi@email.com', password: 'senhaAntiga1' });
  const other = client();
  await other('POST', '/api/auth/login', { email: 'davi@email.com', password: 'senhaAntiga1' });
  const r1 = await client()('POST', '/api/auth/forgot', { email: 'davi@email.com' });
  const r2 = await client()('POST', '/api/auth/forgot', { email: 'naoexiste@email.com' });
  assert.deepEqual(r1.body, r2.body); // mesma resposta
  const msg = mail.sent.find((m) => m.to === 'davi@email.com')!;
  const token = /#redefinir-([\w-]+)/.exec(msg.text)![1];
  assert.equal((await client()('POST', '/api/auth/reset', { token, password: 'fraca' })).status, 400);
  assert.equal((await client()('POST', '/api/auth/reset', { token, password: 'senhaNova2026' })).status, 200);
  assert.equal((await client()('POST', '/api/auth/reset', { token, password: 'outraNova2026' })).status, 400); // uso único
  assert.equal((await other('GET', '/api/me')).status, 401);
  assert.equal((await client()('POST', '/api/auth/login', { email: 'davi@email.com', password: 'senhaNova2026' })).status, 200);
  // Expirado
  await client()('POST', '/api/auth/forgot', { email: 'davi@email.com' });
  const t2 = /#redefinir-([\w-]+)/.exec(mail.sent[mail.sent.length - 1].text)![1];
  clock += 2 * 3600e3;
  assert.equal((await client()('POST', '/api/auth/reset', { token: t2, password: 'senhaNova2027' })).status, 400);
  clock = Date.parse('2026-12-04T15:00:00Z');
});

test('alterar senha e dados: exige senha atual; outros aparelhos saem', async () => {
  const c = client(), tablet = client();
  await c('POST', '/api/auth/signup', { name: 'Eva', email: 'eva@email.com', password: 'senhaForte1' });
  await tablet('POST', '/api/auth/login', { email: 'eva@email.com', password: 'senhaForte1' });
  assert.equal((await c('POST', '/api/me/password', { current: 'errada000', next: 'novaSenha22' })).status, 403);
  assert.equal((await c('POST', '/api/me/password', { current: 'senhaForte1', next: 'novaSenha22' })).status, 200);
  assert.equal((await c('GET', '/api/me')).status, 200);
  assert.equal((await tablet('GET', '/api/me')).status, 401);
  assert.equal((await c('PATCH', '/api/me', { name: 'Eva Lima' })).body.user.name, 'Eva Lima');
  assert.equal((await c('PATCH', '/api/me', { email: 'eva2@email.com' })).status, 403);
  assert.equal((await c('PATCH', '/api/me', { email: 'eva2@email.com', currentPassword: 'novaSenha22' })).body.user.email, 'eva2@email.com');
  assert.equal((await c('POST', '/api/me/tutorial', { done: true })).body.user.tutorialDone, true);
});

test('isolamento: cada usuário só vê e altera os próprios dados', async () => {
  const a = client(), b = client();
  await a('POST', '/api/auth/signup', { name: 'Fábio', email: 'fabio@email.com', password: 'senhaForte1' });
  await b('POST', '/api/auth/signup', { name: 'Gil', email: 'gil@email.com', password: 'senhaForte1' });
  const fabio = [...authStore.users.values()].find((u) => u.email === 'fabio@email.com')!;
  // Cria uma conta bancária via mutate direto (a API de contas segue o mesmo padrão).
  const svc = new FinanceService(finStore, cdi);
  let accId = '';
  await svc.mutate(fabio, undefined, ({ L }) => {
    accId = L.openAccount({ name: 'Conta do Fábio', type: 'checking' }).id;
  });
  const ob = await a('POST', '/api/ledger/commands', { command: encode({ type: 'opening_balance', accountId: accId, amount: Money.parse('5000'), date: '2026-12-01' }) }, { 'idempotency-key': 'abertura-1' });
  assert.equal(ob.status, 200);
  assert.equal((await a('GET', '/api/overview')).body.available, '5000.00');
  // B não enxerga nada de A, e não consegue lançar na conta de A.
  assert.equal((await b('GET', '/api/overview')).body.available, '0.00');
  const attack = await b('POST', '/api/ledger/commands', { command: encode({ type: 'income', accountId: accId, date: '2026-12-02', description: 'x', splits: [] }) }, { 'idempotency-key': 'ataque-01' });
  assert.equal(attack.status, 422);
  assert.equal((await a('GET', '/api/overview')).body.available, '5000.00');
  // Sem cookie, nada.
  const anon = await fetch(base + '/api/overview');
  assert.equal(anon.status, 401);
  // Sem cabeçalho anti-CSRF, ação recusada.
  const csrf = await fetch(base + '/api/auth/logout', { method: 'POST' });
  assert.equal(csrf.status, 403);
});

test('investimentos pela API: CDB criado, calculado no servidor, vinculado à meta', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Helena', email: 'helena@email.com', password: 'senhaForte1' });
  const u = [...authStore.users.values()].find((x) => x.email === 'helena@email.com')!;
  const svc = new FinanceService(finStore, cdi);
  let acc = '', goal = '';
  await svc.mutate(u, undefined, ({ L }) => {
    acc = L.openAccount({ name: 'Conta', type: 'checking' }).id;
    L.execute({ type: 'opening_balance', accountId: acc, amount: Money.parse('10000'), date: date('2026-01-02') }, { idempotencyKey: 'ob' });
    goal = L.createGoal({ name: 'Comprar minha casa', target: Money.parse('200000'), accountId: acc, createdOn: date('2026-05-01'), monthlyPlan: Money.parse('1000') }).id;
  });
  const cr = await c('POST', '/api/investments', { name: 'CDB do meu banco', pct: '110', liquidity: 'daily', date: '2026-06-01', amount: '5000', fromAccountId: acc, goalId: goal });
  assert.equal(cr.status, 201);
  const list = await c('GET', '/api/investments');
  assert.equal(list.body.dashboard.count, 1);
  assert.ok(Number(list.body.dashboard.yield) > 0);
  assert.equal(list.body.cdi.state, 'fresh');
  const det = await c('GET', `/api/investments/${cr.body.investment.id}?mensal=1000`);
  assert.equal(det.body.projection.length, 6);
  const g = await c('GET', `/api/goals/${goal}`);
  assert.ok(Number(g.body.progress.total) > 5000);
  const prev = await c('POST', `/api/investments/${cr.body.investment.id}/redemptions/preview`, { date: '2026-12-04', all: true });
  assert.ok(Number(prev.body.ir) > 0);
  // Outro usuário não acessa o investimento dela.
  const intruder = client();
  await intruder('POST', '/api/auth/signup', { name: 'Ivo', email: 'ivo@email.com', password: 'senhaForte1' });
  assert.equal((await intruder('GET', `/api/investments/${cr.body.investment.id}`)).status, 422);
});

test('rotina do CDI: busca quando falta o dado, tenta de novo se a fonte cair, nunca apaga o que tem', async () => {
  const store = new MemoryCdiStore(CdiSeries.fromPoints(pts.filter((p) => p.date <= '2026-12-01')), { source: 'BCB', fetchedAt: '2026-12-02T12:00:00Z' });
  const now = new Date('2026-12-04T13:30:00Z'); // 10h30 em Brasília
  assert.equal(await shouldSync(store, now), true);
  const down = { name: 'BCB', fetchRange: async () => { throw new Error('503'); } };
  const r = await runCdiJob(store, down, now);
  assert.equal(r.ok, false);
  assert.equal(store.series.lastDate, '2026-12-01');
  assert.equal(await shouldSync(store, new Date('2026-12-04T13:50:00Z')), false); // espera ~1h
  assert.equal(await shouldSync(store, new Date('2026-12-04T14:40:00Z')), true);
  const up = { name: 'BCB', fetchRange: async () => [{ date: date('2026-12-02'), aa: '13.65' }, { date: date('2026-12-03'), aa: '13.65' }] };
  const ok = await runCdiJob(store, up, new Date('2026-12-04T14:40:00Z'));
  assert.equal(ok.ok, true);
  assert.equal(store.series.lastDate, '2026-12-03');
  assert.equal(store.meta.lastError, undefined);
  assert.equal(await shouldSync(store, new Date('2026-12-04T16:00:00Z')), false);
});
