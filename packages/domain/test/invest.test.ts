/** CDI, CDB, impostos, resgate, metas e reserva planejada. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BcbSgsSource, CdbCalculator, CdiSeries, DomainError, FinancialLedger, InvestmentBook, MemoryCdiStore, Money, Planner,
  brazilHolidays, businessDaysBetween, cdiStatus, dailyDiE8, date, iofPct, irRateE4, isBusinessDay, nextBusinessDayAfter,
  parseSgs, projectCdb, syncCdi, taxesOn, type CdiPoint, type LocalDate,
} from '../src/index.ts';

const R = (s: string) => Money.parse(s);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof DomainError) return e.code; throw e; } assert.fail('esperava erro'); };

/** Série com taxa constante em todos os dias úteis do intervalo. */
function flat(aa: string, from: string, to: string): CdiSeries {
  const pts: CdiPoint[] = [];
  for (let d = date(from); d <= to; d = nextBusinessDayAfter(d)) if (isBusinessDay(d)) pts.push({ date: d, aa });
  return CdiSeries.fromPoints(pts);
}

test('calendário: feriados nacionais móveis e Consciência Negra', () => {
  const h26 = brazilHolidays(2026);
  for (const d of ['2026-02-16', '2026-02-17', '2026-04-03', '2026-06-04', '2026-11-20', '2026-12-25']) assert.ok(h26.has(d), d);
  const h25 = brazilHolidays(2025);
  for (const d of ['2025-03-03', '2025-03-04', '2025-04-18', '2025-06-19']) assert.ok(h25.has(d), d);
  assert.equal(brazilHolidays(2023).has('2023-11-20'), false);
  // 2025 teve 252 dias úteis no calendário ANBIMA.
  assert.equal(businessDaysBetween(date('2025-01-01'), date('2026-01-01')), 252);
});

test('fator diário com 8 casas (regra B3) e um ano a 100% do CDI rende o CDI', () => {
  // Fator diário publicado pelo BC (SGS 12) para CDI de 13,65% a.a.: 0,050788% a.d.
  assert.equal(dailyDiE8('13.65'), 50788n);
  const s = flat('13.65', '2025-01-02', '2025-12-31');
  const c = new CdbCalculator(s);
  const v = c.value({ pct: '100', liquidity: 'daily', lots: [{ id: 'a', date: date('2025-01-02'), principal: R('1000') }], redemptions: [] }, date('2026-01-02'));
  // 252 dias úteis: 1000 × 1,1365 ≈ 1136,50 (diferença só de arredondamento do fator diário)
  assert.ok(Math.abs(Number(v.gross.cents) - 113650) <= 2, v.gross.format());
  // 110% do CDI: o percentual incide sobre o fator diário e capitaliza, então rende um pouco
  // mais que 1,1 × 13,65% = 15,015% (≈ 15,11% no ano)
  const v110 = c.value({ pct: '110', liquidity: 'daily', lots: [{ id: 'a', date: date('2025-01-02'), principal: R('1000') }], redemptions: [] }, date('2026-01-02'));
  assert.ok(v110.gross.cents > 115100n && v110.gross.cents < 115130n, v110.gross.format());
  assert.equal(v.accruedThrough, '2025-12-31');
});

test('IR regressivo por idade do aporte e IOF nos primeiros 29 dias', () => {
  assert.deepEqual([180, 181, 360, 361, 720, 721].map(irRateE4), [2250n, 2000n, 2000n, 1750n, 1750n, 1500n]);
  assert.deepEqual([0, 1, 10, 29, 30, 400].map(iofPct), [100n, 96n, 66n, 3n, 0n, 0n]);
  // rendimento de R$ 10,00 em 10 dias: IOF 66% = 6,60; IR 22,5% sobre 3,40 = 0,76
  assert.deepEqual(taxesOn(1000n, 10), { iof: 660n, ir: 76n });
  assert.deepEqual(taxesOn(10000n, 200), { iof: 0n, ir: 2000n });
});

test('dia sem CDI publicado não rende: o cálculo para no último dado', () => {
  const s = flat('13.65', '2026-01-02', '2026-03-31');
  const c = new CdbCalculator(s);
  const pos = { pct: '100', liquidity: 'daily' as const, lots: [{ id: 'a', date: date('2026-01-02'), principal: R('5000') }], redemptions: [] };
  const a = c.value(pos, date('2026-04-01')), b = c.value(pos, date('2026-06-30'));
  assert.equal(a.gross.cents, b.gross.cents);
  assert.equal(b.accruedThrough, '2026-03-31');
});

test('vencimento: rende até o vencimento e não aceita resgate antes', () => {
  const s = flat('13.65', '2026-01-02', '2026-12-04');
  const c = new CdbCalculator(s);
  const pos = { pct: '100', liquidity: 'maturity' as const, maturity: date('2026-06-01'), lots: [{ id: 'a', date: date('2026-01-02'), principal: R('1000') }], redemptions: [] };
  assert.equal(c.value(pos, date('2026-06-01')).gross.cents, c.value(pos, date('2026-12-01')).gross.cents);
  assert.equal(code(() => c.redemption(pos, date('2026-05-29'), 'all')), 'CDB_LOCKED');
  const r = c.redemption(pos, date('2026-06-01'), 'all');
  assert.ok(r.ir.isPositive() && r.iof.isZero());
});

test('resgate parcial consome o aporte mais antigo primeiro e o saldo fecha', () => {
  const s = flat('13.65', '2026-01-02', '2026-12-04');
  const c = new CdbCalculator(s);
  const lots = [{ id: 'old', date: date('2026-01-05'), principal: R('1000') }, { id: 'new', date: date('2026-11-20'), principal: R('2000') }];
  const pos = { pct: '110', liquidity: 'daily' as const, lots, redemptions: [] as never[] };
  const before = c.value(pos, date('2026-12-01'));
  const r = c.redemption(pos, date('2026-12-01'), R('500'));
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].lotId, 'old');
  assert.equal(r.gross.cents, 50000n);
  assert.ok(r.iof.isZero() && r.ir.isPositive()); // aporte antigo: sem IOF, IR 20%
  const after = c.value({ ...pos, redemptions: [{ ...r, id: 'r1' }] as never }, date('2026-12-01'));
  assert.ok(Math.abs(Number(before.gross.cents - after.gross.cents) - 50000) <= 1);
  // Resgatar tudo: o aporte de 11 dias paga IOF.
  const all = c.redemption(pos, date('2026-12-01'), 'all');
  const fresh = all.parts.find((p) => p.lotId === 'new')!;
  assert.ok(fresh.iof.isPositive());
  assert.equal(code(() => c.redemption(pos, date('2026-12-01'), R('999999'))), 'CDB_INSUFFICIENT');
});

test('situação do CDI: em dia, atrasado e vazio; nunca inventa', () => {
  const s = flat('13.65', '2026-11-02', '2026-12-03');
  assert.equal(cdiStatus(s, { source: 'x' }, date('2026-12-04')).state, 'fresh');
  assert.equal(cdiStatus(s, { source: 'x' }, date('2026-12-07')).state, 'fresh'); // seg: último útil publicado é sex
  assert.equal(cdiStatus(s, { source: 'x' }, date('2026-12-09')).state, 'stale');
  assert.equal(cdiStatus(CdiSeries.empty(), { source: 'x' }, date('2026-12-09')).state, 'empty');
});

test('série: trechos compactos voltam idênticos; série de projeção é marcada', () => {
  const s = CdiSeries.fromPoints([
    ...flat('13.65', '2026-10-01', '2026-11-05').toPoints(),
    ...flat('13.40', '2026-11-06', '2026-12-03').toPoints(),
    { date: date('2026-11-21'), aa: '13.40' }, // sábado publicado (exceção): vira ponto isolado
  ]);
  const back = CdiSeries.fromRuns(s.toRuns());
  assert.deepEqual(back.toPoints(), s.toPoints());
  assert.ok(s.toRuns().length <= 4);
  const ext = s.withAssumed('13.40', date('2027-01-29'));
  assert.equal(ext.lastDate, '2026-12-03');
  assert.equal(ext.rate(date('2027-01-04')), '13.40');
  assert.equal(code(() => ext.merge([])), 'CDI_ASSUMED');
});

test('fonte do Banco Central: formato do SGS validado; falha mantém dados e registra erro', async () => {
  assert.deepEqual(parseSgs([{ data: '03/12/2026', valor: '13.65' }]), [{ date: '2026-12-03', aa: '13.65' }]);
  assert.throws(() => parseSgs({ erro: 'x' }), /formato inesperado/);
  assert.throws(() => parseSgs([{ data: '03/12/2026', valor: 'abc' }]), /inválida/);
  const src = new BcbSgsSource(async (url) => {
    assert.match(url, /bcdata\.sgs\.4389\/dados\?formato=json&dataInicial=02\/12\/2026&dataFinal=07\/12\/2026/);
    return { ok: true, status: 200, json: async () => [{ data: '03/12/2026', valor: '13.65' }, { data: '04/12/2026', valor: '13.65' }] };
  });
  const store = new MemoryCdiStore(flat('13.65', '2026-11-02', '2026-12-02'), { source: 'x' });
  const ok = await syncCdi(store, src, date('2026-12-07'), { startIfEmpty: date('2025-01-02') });
  assert.equal(ok.ok, true);
  assert.equal(store.series.lastDate, '2026-12-04');
  assert.equal(ok.status.state, 'fresh');
  const down = new BcbSgsSource(async () => { throw new Error('ECONNRESET'); });
  const bad = await syncCdi(store, down, date('2026-12-09'), { startIfEmpty: date('2025-01-02') });
  assert.equal(bad.ok, false);
  assert.equal(store.series.lastDate, '2026-12-04');
  assert.match(store.meta.lastError!, /indisponível/);
  assert.equal(bad.status.state, 'stale');
  assert.ok(store.meta.fetchedAt); // guarda a data da última atualização válida
});

test('projeção: estimativa com aporte mensal, impostos e limite no vencimento', () => {
  const s = flat('13.65', '2026-01-02', '2026-12-03');
  const pos = { pct: '110', liquidity: 'daily' as const, lots: [{ id: 'a', date: date('2026-12-01'), principal: R('5000') }], redemptions: [] };
  const p = projectCdb(s, pos, date('2026-12-04'));
  assert.deepEqual(p.map((x) => x.label), ['30 dias', '3 meses', '6 meses', '1 ano', '2 anos', '5 anos']);
  for (let i = 1; i < p.length; i++) assert.ok(p[i].gross.cents > p[i - 1].gross.cents);
  assert.ok(p[0].taxes.isPositive());
  assert.equal(p[5].invested.cents, 500000n);
  // 1 ano a 110% de 13,65% ≈ 15%: ~R$ 750 bruto; IR de 17,5% (366 dias)
  assert.ok(p[3].yield.cents > 70000n && p[3].yield.cents < 80000n, p[3].yield.format());
  assert.equal(p[3].taxes.cents, (p[3].yield.cents * 1750n) / 10000n);
  const m = projectCdb(s, pos, date('2026-12-04'), { monthly: R('1000') });
  assert.equal(m[3].invested.cents, 500000n + 12n * 100000n);
  const mat = projectCdb(s, { ...pos, liquidity: 'maturity', maturity: date('2027-06-01') }, date('2026-12-04'));
  assert.ok(mat[3].cappedAtMaturity && mat[3].date === '2027-06-01');
});

// ---------- Integração com contabilidade, metas e planejamento ----------

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('20000'), date: date('2026-01-02') }, { idempotencyKey: 'ob' });
  const book = new InvestmentBook(L, flat('13.65', '2026-01-02', '2026-12-03'));
  return { L, nu, book };
}

test('aplicação é transferência (patrimônio igual), rendimento não entra na conta nem vira receita', () => {
  const { L, nu, book } = setup();
  const nw0 = L.netWorth().netWorth;
  const inv = book.create({ name: 'CDB do banco', institution: 'Nubank', pct: '110', liquidity: 'daily', date: date('2026-06-01'), amount: R('5000'), fromAccountId: nu.id });
  assert.equal(L.balance(nu.id).cents, 1500000n);
  assert.equal(L.netWorth().netWorth.cents, nw0.cents);
  assert.equal(L.getAccount(inv.accountId).countsAsAvailable, false);
  const d = book.dashboard(date('2026-12-04'));
  assert.ok(d.yield.isPositive() && d.monthYield.isPositive() && d.lastDayYield.isPositive());
  assert.equal(d.accruedThrough, '2026-12-03');
  assert.equal(L.balance(nu.id).cents, 1500000n);
  assert.equal(L.monthlyResult(date('2026-12-04').slice(0, 7) as never).income.cents, 0n);
  assert.ok(L.trialBalance().isZero());
});

test('lançamentos do investimento não se excluem pelo diário', () => {
  const { L, nu, book } = setup();
  book.create({ name: 'CDB', pct: '100', liquidity: 'daily', date: date('2026-06-01'), amount: R('1000'), fromAccountId: nu.id });
  const entry = L.listEntries().find((e) => e.description.startsWith('Aplicação'))!;
  assert.equal(code(() => L.execute({ type: 'void', entryId: entry.id, reason: 'x' }, { idempotencyKey: 'v' })), 'MANAGED_ENTRY');
});

test('resgate: principal volta, rendimento bruto vira receita e IR vira despesa; desfazer volta tudo', () => {
  const { L, nu, book } = setup();
  const inv = book.create({ name: 'CDB', pct: '100', liquidity: 'daily', date: date('2026-06-01'), amount: R('5000'), fromAccountId: nu.id });
  const prev = book.previewRedemption(inv.id, date('2026-12-04'), 'all');
  const r = book.redeem(inv.id, { date: date('2026-12-04'), gross: 'all', toAccountId: nu.id });
  assert.equal(r.net.cents, prev.net.cents);
  assert.equal(L.balance(nu.id).cents, 1500000n + r.net.cents);
  assert.ok(L.balance(inv.accountId).isZero());
  const res = L.monthlyResult('2026-12' as never);
  assert.equal(res.income.cents, r.yield.cents);
  assert.equal(res.expense.cents, r.ir.cents + r.iof.cents);
  assert.ok(L.listCategories().some((c) => c.name === 'Rendimentos de investimentos'));
  book.archive(inv.id, date('2026-12-04'));
  assert.equal(book.list().length, 0);
  book.undoRedemption(r.id);
  assert.equal(L.balance(nu.id).cents, 1500000n);
  assert.equal(book.list().length, 1);
  assert.ok(L.trialBalance().isZero());
});

test('CDI desatualizado: resgate não é calculado com taxa inventada', () => {
  const { nu, book } = setup();
  const inv = book.create({ name: 'CDB', pct: '100', liquidity: 'daily', date: date('2026-06-01'), amount: R('5000'), fromAccountId: nu.id });
  assert.equal(code(() => book.redeem(inv.id, { date: date('2026-12-15'), gross: 'all', toAccountId: nu.id })), 'CDI_STALE');
  assert.equal(code(() => book.create({ name: 'Velho', pct: '100', liquidity: 'daily', date: date('2025-06-01'), amount: R('1'), fromAccountId: nu.id })), 'CDI_NO_HISTORY');
});

test('meta com CDB: soma separado + líquido do CDB, sem contar duas vezes ao aplicar', () => {
  const { L, nu, book } = setup();
  const g = L.createGoal({ name: 'Comprar minha casa', icon: 'casa', target: R('200000'), accountId: nu.id, createdOn: date('2026-05-01'), monthlyPlan: R('1000') });
  L.moveGoal(g.id, R('3000'), date('2026-05-10'));
  const inv = book.create({ name: 'CDB da casa', pct: '110', liquidity: 'daily', goalId: g.id, date: date('2026-06-01'), amount: R('2000'), fromAccountId: nu.id });
  // R$ 2.000 saíram da separação na conta e foram para o CDB.
  assert.equal(L.goalSaved(g.id).cents, 100000n);
  const p = book.goalProgress(g.id, date('2026-12-04'));
  assert.equal(p.earmarked.cents, 100000n);
  assert.equal(p.invested.cents, 200000n);
  assert.ok(p.investedNet.cents > 200000n && p.total.cents > 300000n);
  assert.equal(p.total.cents, p.earmarked.cents + p.investedNet.cents);
  assert.equal(p.missing.cents, 20000000n - p.total.cents);
  assert.ok(p.etaMonths && p.etaMonths > 100 && p.etaWithYield);
  // Outro CDB para outra meta tem acompanhamento próprio.
  const carro = L.createGoal({ name: 'Carro', target: R('50000'), accountId: nu.id, createdOn: date('2026-05-01') });
  book.create({ name: 'CDB do carro', pct: '100', liquidity: 'daily', goalId: carro.id, date: date('2026-07-01'), amount: R('1000'), fromAccountId: nu.id });
  assert.equal(book.linkedTo(g.id).length, 1);
  assert.equal(book.goalProgress(carro.id, date('2026-12-04')).invested.cents, 100000n);
  // Desfazer o aporte devolve a separação.
  book.removeContribution(book.lotsOf(inv.id)[0].id);
  assert.equal(L.goalSaved(g.id).cents, 300000n);
  const hist = book.goalHistory(g.id, date('2026-12-04'));
  assert.equal(hist[hist.length - 1].total.cents, 300000n);
});

test('reserva planejada: reduz o pode gastar pelo caixa, não é gasto, e cai conforme guarda', () => {
  const { L, nu, book } = setup();
  const g = L.createGoal({ name: 'Casa', target: R('200000'), accountId: nu.id, createdOn: date('2026-11-01'), monthlyPlan: R('1000') });
  const plain = new Planner(L, { savingsGoal: Money.zero(), minBalance: Money.zero() });
  const withRes = new Planner(L, { savingsGoal: Money.zero(), minBalance: Money.zero(), reserve: (m, b) => book.reserve(m, b) });
  const d = date('2026-12-04');
  assert.equal(plain.limitFor(d).byCash.sub(withRes.limitFor(d).byCash).cents, 100000n);
  assert.equal(withRes.summary('2026-12' as never, d).expense.cents, 0n);
  // Sem renda nem meta de economia configuradas: vale o caixa menos a reserva (não trava em zero).
  assert.equal(withRes.limitFor(d).basis, 'cash');
  assert.ok(withRes.limitFor(d).limit.isPositive());
  // Guardou R$ 400 no CDB vinculado: falta R$ 600. O limite pelo caixa não cai duas vezes
  // (saíram 400 da conta e a reserva pendente caiu 400).
  const beforeAporte = withRes.limitFor(d).byCash;
  book.create({ name: 'CDB casa', pct: '110', liquidity: 'daily', goalId: g.id, date: date('2026-12-02'), amount: R('400'), fromAccountId: nu.id });
  const r = book.reserve('2026-12' as never, d);
  assert.equal(r.pending.cents, 60000n);
  // pelo caixa: saíram 400 da conta e a reserva pendente caiu 400 → limite igual ao de antes do aporte
  assert.equal(plain.limitFor(d).byCash.sub(withRes.limitFor(d).byCash).cents, 60000n);
  assert.equal(withRes.limitFor(d).byCash.cents, beforeAporte.cents);
  assert.equal(withRes.summary('2026-12' as never, d).reserve!.done.cents, 40000n);
});

test('fotografia: ledger e carteira voltam idênticos (centavos, metas, travas)', () => {
  const { L, nu, book } = setup();
  const g = L.createGoal({ name: 'Casa', target: R('200000'), accountId: nu.id, createdOn: date('2026-05-01'), monthlyPlan: R('1000') });
  const inv = book.create({ name: 'CDB', pct: '110', liquidity: 'daily', goalId: g.id, date: date('2026-06-01'), amount: R('5000'), fromAccountId: nu.id });
  const json = JSON.stringify({ l: L.toSnapshot(), b: book.toSnapshot() });
  const back = JSON.parse(json);
  const L2 = FinancialLedger.fromSnapshot(back.l);
  const b2 = InvestmentBook.fromSnapshot(L2, back.b, book.series);
  assert.equal(L2.balance(nu.id).cents, L.balance(nu.id).cents);
  assert.equal(L2.listGoals()[0].monthlyPlan!.cents, 100000n);
  assert.equal(b2.valuation(inv.id, date('2026-12-04')).gross.cents, book.valuation(inv.id, date('2026-12-04')).gross.cents);
  assert.ok(L2.trialBalance().isZero());
  assert.equal(code(() => L2.execute({ type: 'void', entryId: L2.listEntries().find((e) => e.description.startsWith('Aplicação'))!.id, reason: 'x' }, { idempotencyKey: 'v2' })), 'MANAGED_ENTRY');
  assert.ok(Object.isFrozen(L2.listEntries()[0]));
  // idempotência sobrevive
  const again = L2.execute({ type: 'opening_balance', accountId: nu.id, amount: R('20000'), date: date('2026-01-02') }, { idempotencyKey: 'ob' });
  assert.equal(again.replayed, true);
});
