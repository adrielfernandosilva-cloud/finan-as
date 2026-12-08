/** Resumo diário inteligente: exemplos da especificação e regras de não duplicidade. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FinancialLedger, Money, Planner, competence, date } from '../src/index.ts';

const R = (s: string) => Money.parse(s);
let n = 0;
const k = () => `p${++n}`;

function base(open = '2000') {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  const po = L.openAccount({ name: 'Poupança', type: 'savings' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R(open), date: date('2026-10-01') }, { idempotencyKey: k() });
  L.execute({ type: 'opening_balance', accountId: po.id, amount: R('50000'), date: date('2026-10-01') }, { idempotencyKey: k() });
  const sal = L.createCategory({ name: 'Salário', kind: 'income' });
  const ali = L.createCategory({ name: 'Alimentação', kind: 'expense' });
  const mer = L.createCategory({ name: 'Mercado', kind: 'expense', parentId: ali.id });
  const lz = L.createCategory({ name: 'Lazer', kind: 'expense' });
  const spend = (d: string, v: string, cat = mer.id) => L.execute({ type: 'expense', accountId: nu.id, date: date(d), description: 'g', paymentMethod: 'pix', splits: [{ categoryId: cat, amount: R(v) }] }, { idempotencyKey: k() });
  const earn = (d: string, v: string) => L.execute({ type: 'income', accountId: nu.id, date: date(d), description: 'Salário', splits: [{ categoryId: sal.id, amount: R(v) }] }, { idempotencyKey: k() });
  return { L, nu, po, sal, ali, mer, lz, spend, earn };
}
const none = { savingsGoal: Money.zero(), minBalance: Money.zero() };

describe('exemplos da especificação', () => {
  test('renda R$ 4.000, gastos R$ 3.000: economia R$ 1.000, 25%', () => {
    const { L, spend, earn } = base();
    earn('2026-11-05', '4000');
    spend('2026-11-06', '1800'); spend('2026-11-15', '1200');
    const s = new Planner(L, { ...none, savingsGoal: R('1000') }).summary(competence('2026-11'), date('2026-11-30'));
    assert.equal(s.income.toDecimalString(), '4000.00');
    assert.equal(s.expense.toDecimalString(), '3000.00');
    assert.equal(s.saved.toDecimalString(), '1000.00');
    assert.equal(s.rate, 25);
    assert.equal(s.goalProgress, 100);
  });

  test('sobram R$ 900 depois das obrigações e faltam 30 dias: pode gastar R$ 30 por dia', () => {
    const { L, nu, mer } = base('2000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 1, dueDay: 10, paymentAccountId: nu.id });
    // compra de outubro na fatura que fecha 01/11 e vence 10/11
    L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-10-20'), description: 'x', installments: 1, splits: [{ categoryId: mer.id, amount: R('1100') }] }, { idempotencyKey: k() });
    const lf = new Planner(L, none).limitFor(date('2026-11-01'));
    assert.equal(lf.daysLeft, 30);
    assert.equal(lf.free.toDecimalString(), '900.00');
    assert.equal(lf.limit.toDecimalString(), '30.00');
    assert.equal(lf.basis, 'cash');
  });

  test('R$ 10 por dia viram R$ 300 em 30 dias e R$ 3.650 em um ano', () => {
    const { L } = base();
    const s = new Planner(L, none).simulate(competence('2026-11'), date('2026-11-10'), { perDaySaving: R('10') });
    assert.equal(s.perDay.d30.toDecimalString(), '300.00');
    assert.equal(s.perDay.d365.toDecimalString(), '3650.00');
  });
});

describe('limite diário', () => {
  test('recalcula a cada dia: gastar mais hoje reduz o limite de amanhã', () => {
    const { L, spend } = base('3000');
    const P1 = new Planner(L, none);
    assert.equal(P1.limitFor(date('2026-11-01')).limit.toDecimalString(), '100.00');
    spend('2026-11-01', '390');
    const P2 = new Planner(L, none);
    const rows = P2.month(competence('2026-11'), date('2026-11-02'));
    assert.equal(rows[0].diff!.toDecimalString(), '-290.00', 'passou R$ 290 do limite no dia 1');
    assert.equal(rows[1].limit.toDecimalString(), '90.00', '(3000 − 390) ÷ 29');
  });

  test('pela meta: renda R$ 4.000 e meta R$ 1.000 deixam R$ 3.000 para o mês', () => {
    const { L } = base('100000');
    const lf = new Planner(L, { expectedIncome: R('4000'), savingsGoal: R('1000'), minBalance: Money.zero() }).limitFor(date('2026-11-01'));
    assert.equal(lf.basis, 'goal');
    assert.equal(lf.limit.toDecimalString(), '100.00');
  });

  test('saldo mínimo e poupança: dinheiro guardado não vira limite', () => {
    const { L } = base('1500');
    const lf = new Planner(L, { savingsGoal: Money.zero(), minBalance: R('600') }).limitFor(date('2026-11-01'));
    assert.equal(lf.free.toDecimalString(), '900.00', 'R$ 50.000 da poupança não contam');
  });

  test('limite nunca negativo e nunca promete centavo a mais', () => {
    const { L, spend } = base('100');
    spend('2026-11-01', '500');
    const lf = new Planner(L, none).limitFor(date('2026-11-02'));
    assert.ok(lf.limit.isZero());
    const { L: L2 } = base('100');
    assert.equal(new Planner(L2, none).limitFor(date('2026-11-01')).limit.toDecimalString(), '3.33');
  });
});

describe('cartão no resumo diário', () => {
  test('compra no cartão conta como gasto no dia da compra; o pagamento da fatura não conta de novo', () => {
    const { L, nu, mer } = base('3000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 20, dueDay: 28, paymentAccountId: nu.id });
    L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-05'), description: 'Mercado', installments: 1, splits: [{ categoryId: mer.id, amount: R('200') }] }, { idempotencyKey: k() });
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-11'), fromAccountId: nu.id, amount: R('200'), date: date('2026-11-28') }, { idempotencyKey: k() });
    const P = new Planner(L, none);
    const d5 = P.flows(date('2026-11-05')), d28 = P.flows(date('2026-11-28'));
    assert.equal(d5.expense.toDecimalString(), '200.00');
    assert.equal(d5.cardExpense.toDecimalString(), '200.00');
    assert.ok(d28.expense.isZero(), 'pagamento não é gasto');
    assert.equal(d28.invoicePayments.toDecimalString(), '200.00');
    const rows = P.month(competence('2026-11'), date('2026-11-30'));
    assert.equal(rows[4].balance.toDecimalString(), '3000.00', 'saldo não muda na compra');
    assert.equal(rows[27].balance.toDecimalString(), '2800.00', 'muda no pagamento');
    assert.equal(P.summary(competence('2026-11'), date('2026-11-30')).expense.toDecimalString(), '200.00', 'R$ 200 contados uma vez');
  });

  test('o limite de um dia passado só considera compras conhecidas naquele dia', () => {
    const { L, nu, mer } = base('3000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 20, dueDay: 28, paymentAccountId: nu.id });
    const before = new Planner(L, none).limitFor(date('2026-11-10')).limit;
    L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-15'), description: 'x', installments: 1, splits: [{ categoryId: mer.id, amount: R('600') }] }, { idempotencyKey: k() });
    const P = new Planner(L, none);
    assert.ok(P.limitFor(date('2026-11-10')).limit.equals(before), 'dia 10 não sabia da compra do dia 15');
    // dia 16: fatura de 600 vencendo dia 28 já reservada
    assert.equal(P.limitFor(date('2026-11-16')).byCash.toDecimalString(), '2400.00');
  });

  test('parcelado conta parcela por parcela, no mesmo dia do mês da compra; não lança o total de uma vez', () => {
    const { L, nu, mer, ali } = base('3000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 20, dueDay: 28, paymentAccountId: nu.id });
    L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-02'), description: 'TV', installments: 10, splits: [{ categoryId: mer.id, amount: R('3000') }] }, { idempotencyKey: k() });
    const P = new Planner(L, none);
    assert.equal(P.flows(date('2026-11-02')).expense.toDecimalString(), '300.00');
    assert.equal(P.flows(date('2026-12-02')).expense.toDecimalString(), '300.00');
    assert.equal(P.flows(date('2027-08-02')).expense.toDecimalString(), '300.00', 'décima parcela');
    assert.ok(P.flows(date('2027-09-02')).expense.isZero());
    assert.equal(P.limitFor(date('2026-11-03')).byCash.toDecimalString(), '2700.00', 'reserva só a fatura de novembro');
    assert.equal(P.summary(competence('2026-11'), date('2026-11-30')).expense.toDecimalString(), '300.00');
    assert.equal(P.spendingByCategory(date('2026-11-01'), date('2026-11-30')).get(ali.id)!.total.toDecimalString(), '300.00', 'categorias usam a mesma regra');
  });

  test('parcelas que ainda vão cair no mês já saem do limite pela meta', () => {
    const { L, nu, mer } = base('100000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 20, dueDay: 28, paymentAccountId: nu.id });
    L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-10-20'), description: 'x', installments: 2, splits: [{ categoryId: mer.id, amount: R('600') }] }, { idempotencyKey: k() });
    // segunda parcela cai em 20/11: com renda 4.000 e meta 1.000, sobram 3.000 − 300 = 2.700 para 30 dias
    const lf = new Planner(L, { expectedIncome: R('4000'), savingsGoal: R('1000'), minBalance: Money.zero() }).limitFor(date('2026-11-01'));
    assert.equal(lf.free.toDecimalString(), '2700.00');
    assert.equal(lf.limit.toDecimalString(), '90.00');
  });

  test('excluir parcelado: parcelas futuras somem do gasto e as já contadas voltam como crédito no dia', () => {
    const { L, nu, mer } = base('3000');
    const card = L.createCard({ name: 'C', limit: R('5000'), closingDay: 20, dueDay: 28, paymentAccountId: nu.id });
    const r = L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-10-02'), description: 'TV', installments: 6, splits: [{ categoryId: mer.id, amount: R('600') }] }, { idempotencyKey: k() });
    L.execute({ type: 'reversal', entryId: r.entries[0].id, date: date('2026-11-25'), reason: 'cancelada' }, { idempotencyKey: k() });
    const P = new Planner(L, none);
    // outubro e novembro faturados (fecham 20/10 e 20/11): crédito de 200 em 25/11
    assert.equal(P.flows(date('2026-10-02')).expense.toDecimalString(), '100.00');
    assert.equal(P.flows(date('2026-11-25')).expense.toDecimalString(), '-200.00');
    assert.ok(P.flows(date('2026-12-02')).expense.isZero(), 'dezembro em diante não conta mais');
    const total = P.totals(date('2026-10-01'), date('2027-06-30')).expense;
    assert.ok(total.isZero(), 'no fim, a compra cancelada soma zero');
  });
});

describe('simulador e análises', () => {
  test('ritmo atual, corte de 20% e acúmulo', () => {
    const { L, spend, earn } = base('3000');
    earn('2026-11-01', '6000');
    for (let d = 1; d <= 10; d++) spend(`2026-11-${String(d).padStart(2, '0')}`, '100');
    const P = new Planner(L, { expectedIncome: R('6000'), savingsGoal: R('1000'), minBalance: Money.zero() });
    const s = P.simulate(competence('2026-11'), date('2026-11-10'), { cutPercent: 20 });
    assert.equal(s.dailyAverage.toDecimalString(), '100.00');
    assert.equal(s.projectedExpense.toDecimalString(), '3000.00');
    assert.equal(s.projectedSaving.toDecimalString(), '3000.00');
    assert.equal(s.projectedRate, 50);
    assert.equal(s.cutSaving.toDecimalString(), '600.00');
    assert.deepEqual(s.accumulate.map((a) => a.atPace.toDecimalString()), ['9000.00', '18000.00', '36000.00']);
    assert.equal(s.accumulate[0].withCut.toDecimalString(), '10800.00');
  });

  test('categoria: média dos meses anteriores para simular cortar o gasto', () => {
    const { L, spend, lz } = base('9000');
    spend('2026-10-05', '300', lz.id); spend('2026-11-05', '50', lz.id);
    const P = new Planner(L, none);
    assert.equal(P.categoryMonthlyAverage(lz.id, competence('2026-11')).toDecimalString(), '300.00', 'média só dos meses anteriores com gasto (outubro)');
  });

  test('análises comparam com o mesmo período do mês anterior e citam o número', () => {
    const { L, spend, earn, lz } = base('9000');
    earn('2026-10-05', '4000'); earn('2026-11-05', '4000');
    spend('2026-10-06', '1000'); spend('2026-11-06', '1500'); spend('2026-11-07', '200', lz.id);
    const ins = new Planner(L, none).insights(competence('2026-11'), date('2026-11-10'));
    const text = ins.map((i) => i.text).join('\n');
    assert.match(text, /70% maiores/);
    assert.match(text, /R\$ 500,00 a mais com alimentação/);
    assert.match(text, /economizou R\$ 700,00 a menos/);
  });
});
