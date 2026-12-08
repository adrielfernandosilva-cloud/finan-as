/**
 * Cartões de crédito: faturas, parcelas, pagamento, estorno, edição e previsão.
 * Os dois primeiros testes são os exemplos da especificação do usuário.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DomainError, FinancialLedger, Money, competence, date, invoiceMonthFor, dueDate, paymentDate, closingDate,
} from '../src/index.ts';

const R = (s: string) => Money.parse(s);
let n = 0;
const k = () => `c${++n}`;
const code = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof DomainError) return e.code; throw e; } assert.fail('esperava erro'); };

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('5000'), date: date('2026-01-01') }, { idempotencyKey: k() });
  const ali = L.createCategory({ name: 'Alimentação', kind: 'expense' });
  const ele = L.createCategory({ name: 'Eletrônicos', kind: 'expense' });
  // fecha dia 3, vence dia 10
  const card = L.createCard({ name: 'Roxinho', limit: R('3000'), closingDay: 3, dueDay: 10, paymentAccountId: nu.id });
  const buy = (d: string, v: string, desc = 'Compra', installments = 1, cat = ali.id) =>
    L.execute({ type: 'card_purchase', cardId: card.id, date: date(d), description: desc, installments, splits: [{ categoryId: cat, amount: R(v) }] }, { idempotencyKey: k() });
  return { L, nu, ali, ele, card, buy };
}

describe('calendário do cartão', () => {
  test('compra no dia do fechamento já vai para a fatura seguinte', () => {
    const c = { closingDay: 3, dueDay: 10 };
    assert.equal(invoiceMonthFor(c, date('2026-11-02')), '2026-11');
    assert.equal(invoiceMonthFor(c, date('2026-11-03')), '2026-12');
    assert.equal(invoiceMonthFor(c, date('2026-12-15')), '2027-01');
  });
  test('vencimento antes do fechamento cai no mês seguinte; fim de semana vai para o dia útil', () => {
    const c = { closingDay: 25, dueDay: 5 };
    assert.equal(dueDate(c, competence('2026-11')), '2026-12-05');
    assert.equal(paymentDate(c, competence('2026-11')), '2026-12-07', '05/12/2026 é sábado');
    assert.equal(closingDate({ closingDay: 31, dueDay: 8 }, competence('2026-02')), '2026-02-28');
  });
});

describe('exemplos da especificação', () => {
  test('R$ 50 + 30 + 20 no cartão: fatura de R$ 100, saldo bancário intacto até o pagamento', () => {
    const { L, nu, card, buy } = setup();
    buy('2026-11-05', '50'); buy('2026-11-12', '30'); buy('2026-11-20', '20');
    const today = date('2026-11-25');
    const inv = L.invoices(card.id, today).find((i) => i.month === '2026-12')!;
    assert.equal(inv.total.toDecimalString(), '100.00');
    assert.equal(inv.lines.length, 3);
    assert.equal(inv.status, 'open');
    assert.equal(inv.dueDate, '2026-12-10');
    assert.equal(L.balance(nu.id).toDecimalString(), '5000.00', 'compras não tocam a conta');
    // Visão de caixa: nenhuma despesa em novembro
    assert.ok(L.cashSummary(competence('2026-11')).expense.isZero());
    // Previsão: uma única saída de R$ 100 no vencimento
    const flows = L.plannedCashFlows(today);
    assert.equal(flows.length, 1);
    assert.equal(flows[0].amount.toDecimalString(), '-100.00');
    assert.equal(flows[0].date, '2026-12-10');
    // Pagamento: sai da conta uma vez, fatura fica paga, limite liberado
    assert.equal(L.cardLimit(card.id).available.toDecimalString(), '2900.00');
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('100'), date: date('2026-12-10') }, { idempotencyKey: k() });
    assert.equal(L.balance(nu.id).toDecimalString(), '4900.00');
    const after = L.invoices(card.id, date('2026-12-10')).find((i) => i.month === '2026-12')!;
    assert.equal(after.status, 'paid');
    assert.equal(after.paidAt, '2026-12-10');
    assert.equal(L.cardLimit(card.id).available.toDecimalString(), '3000.00');
    assert.equal(L.cashSummary(competence('2026-12')).expense.toDecimalString(), '100.00', 'a fatura é uma única despesa de caixa');
    assert.equal(L.plannedCashFlows(date('2026-12-10')).length, 0);
    // Resultado por competência: R$ 100 de despesa em novembro, nenhuma em dezembro (sem duplicidade)
    assert.equal(L.monthlyResult(competence('2026-11')).expense.toDecimalString(), '100.00');
    assert.ok(L.monthlyResult(competence('2026-12')).expense.isZero());
    assert.ok(L.trialBalance().isZero());
  });

  test('R$ 600 em 6x: R$ 100 em seis faturas, parcelas pagas e restantes, previsão futura', () => {
    const { L, nu, card, buy, ele } = setup();
    const r = buy('2026-11-10', '600', 'Fone', 6, ele.id);
    const plan = L.listPlans(card.id).find((p) => p.id === r.entries[0].id)!;
    assert.deepEqual(plan.items.map((i) => i.invoiceMonth), ['2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05']);
    assert.ok(plan.items.every((i) => i.amount.equals(R('100'))));
    assert.equal(L.cardLimit(card.id).used.toDecimalString(), '600.00', 'limite comprometido pelo total');
    // Pagar as duas primeiras faturas
    for (const [m, d] of [['2026-12', '2026-12-10'], ['2027-01', '2027-01-11']] as const) {
      L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence(m), fromAccountId: nu.id, amount: R('100'), date: date(d) }, { idempotencyKey: k() });
    }
    const invs = L.invoices(card.id, date('2027-01-15'));
    const paidN = plan.items.filter((i) => invs.find((v) => v.month === i.invoiceMonth)!.status === 'paid').length;
    assert.equal(paidN, 2);
    const fut = L.plannedCashFlows(date('2027-01-15'));
    assert.equal(fut.length, 4, 'quatro parcelas ainda por vir');
    assert.ok(Money.sum(fut.map((f) => f.amount)).equals(R('-400')));
    assert.equal(L.cardLimit(card.id).used.toDecimalString(), '400.00');
    assert.equal(L.balance(nu.id).toDecimalString(), '4800.00');
    // Os R$ 600 nunca aparecem como saída de caixa de uma vez
    assert.equal(L.cashSummary(competence('2026-11')).expense.toDecimalString(), '0.00');
    assert.equal(L.cashSummary(competence('2026-12')).expense.toDecimalString(), '100.00');
  });

  test('centavos: R$ 100 em 3x = 33,34 + 33,33 + 33,33', () => {
    const { L, card, buy } = setup();
    buy('2026-11-10', '100', 'x', 3);
    assert.deepEqual(L.listPlans(card.id)[0].items.map((i) => i.amount.toDecimalString()), ['33.34', '33.33', '33.33']);
  });
});

describe('ciclo da fatura', () => {
  test('status: aberta, fechada, vencida, paga; previsão de vencida entra hoje', () => {
    const { L, nu, card, buy } = setup();
    buy('2026-11-05', '80');
    assert.equal(L.invoices(card.id, date('2026-11-20')).at(-1)!.status, 'open');
    assert.equal(L.invoices(card.id, date('2026-12-05'))[0].status, 'closed');
    assert.equal(L.invoices(card.id, date('2026-12-11'))[0].status, 'overdue');
    assert.equal(L.plannedCashFlows(date('2026-12-11'))[0].date, '2026-12-11');
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('80'), date: date('2026-12-12') }, { idempotencyKey: k() });
    assert.equal(L.invoices(card.id, date('2026-12-12'))[0].status, 'paid');
  });

  test('pagamento parcial: saldo restante passa para a próxima fatura quando ela fecha, sem contar duas vezes', () => {
    const { L, nu, card, buy } = setup();
    buy('2026-11-05', '500');
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('200'), date: date('2026-12-10') }, { idempotencyKey: k() });
    buy('2026-12-15', '50');
    // Antes do fechamento de janeiro: dezembro deve 300, janeiro tem 50
    let invs = L.invoices(card.id, date('2026-12-20'));
    assert.equal(invs[0].outstanding.toDecimalString(), '300.00');
    assert.equal(invs[1].total.toDecimalString(), '50.00');
    assert.ok(Money.sum(L.plannedCashFlows(date('2026-12-20')).map((f) => f.amount)).equals(R('-350')));
    // Depois do fechamento de janeiro: saldo levado
    invs = L.invoices(card.id, date('2027-01-05'));
    assert.equal(invs[0].status, 'carried');
    assert.ok(invs[0].outstanding.isZero());
    assert.equal(invs[1].total.toDecimalString(), '350.00');
    assert.ok(Money.sum(L.plannedCashFlows(date('2027-01-05')).map((f) => f.amount)).equals(R('-350')));
    assert.equal(code(() => L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('1'), date: date('2027-01-05') }, { idempotencyKey: k() })), 'INVOICE_CARRIED');
  });

  test('não paga mais do que deve nem paga fatura quitada', () => {
    const { L, nu, card, buy } = setup();
    buy('2026-11-05', '80');
    assert.equal(code(() => L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('80.01'), date: date('2026-12-10') }, { idempotencyKey: k() })), 'PAYMENT_EXCEEDS');
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('80'), date: date('2026-12-10') }, { idempotencyKey: 'pay' });
    assert.equal(code(() => L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('1'), date: date('2026-12-11') }, { idempotencyKey: k() })), 'INVOICE_PAID');
    // Toque duplo no "pagar": mesma chave, nada duplicado
    const r = L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('80'), date: date('2026-12-10') }, { idempotencyKey: 'pay' });
    assert.ok(r.replayed);
    assert.equal(L.balance(nu.id).toDecimalString(), '4920.00');
  });

  test('estornar um pagamento reabre a fatura', () => {
    const { L, nu, card, buy } = setup();
    buy('2026-11-05', '80');
    const p = L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('80'), date: date('2026-12-10') }, { idempotencyKey: k() });
    L.execute({ type: 'reversal', entryId: p.entries[0].id, date: date('2026-12-10'), reason: 'pix devolvido' }, { idempotencyKey: k() });
    const inv = L.invoices(card.id, date('2026-12-10'))[0];
    assert.equal(inv.outstanding.toDecimalString(), '80.00');
    assert.equal(L.balance(nu.id).toDecimalString(), '5000.00');
  });
});

describe('excluir e editar compras', () => {
  test('excluir parcelada depois de 2 faturas fechadas: tira as futuras e credita as já cobradas', () => {
    const { L, card, buy } = setup();
    const r = buy('2026-11-10', '600', 'Fone', 6);
    L.execute({ type: 'reversal', entryId: r.entries[0].id, date: date('2027-01-20'), reason: 'cancelada' }, { idempotencyKey: k() });
    const invs = L.invoices(card.id, date('2027-01-20'));
    const feb = invs.find((i) => i.month === '2027-02')!;
    assert.equal(feb.lines.find((l) => l.kind === 'credit')!.amount.toDecimalString(), '-200.00');
    assert.ok(feb.lines.every((l) => l.kind !== 'installment'));
    assert.ok(!invs.some((i) => i.month > '2027-02'), 'faturas futuras sumiram');
    assert.ok(L.cardLimit(card.id).used.isZero());
    // dívida = soma das faturas em aberto
    assert.ok(Money.sum(invs.map((i) => i.outstanding)).equals(L.cardLimit(card.id).used));
  });

  test('editar compra antes do fechamento: fatura atualiza sem crédito; depois do fechamento: crédito + nova', () => {
    const { L, card, buy, ali } = setup();
    const a = buy('2026-11-05', '90', 'Mercado');
    L.execute({ type: 'correction', entryId: a.entries[0].id, reason: 'valor', effectiveDate: date('2026-11-20'),
      replacement: { type: 'card_purchase', cardId: card.id, date: date('2026-11-05'), description: 'Mercado', installments: 1, splits: [{ categoryId: ali.id, amount: R('85') }] } }, { idempotencyKey: k() });
    let inv = L.invoices(card.id, date('2026-11-20')).find((i) => i.month === '2026-12')!;
    assert.equal(inv.total.toDecimalString(), '85.00');
    assert.equal(inv.lines.length, 1);

    const b = buy('2026-11-06', '40', 'Padaria');
    L.execute({ type: 'correction', entryId: b.entries[0].id, reason: 'valor', effectiveDate: date('2026-12-05'),
      replacement: { type: 'card_purchase', cardId: card.id, date: date('2026-11-06'), description: 'Padaria', installments: 1, splits: [{ categoryId: ali.id, amount: R('14') }] } }, { idempotencyKey: k() });
    const invs = L.invoices(card.id, date('2026-12-05'));
    inv = invs.find((i) => i.month === '2026-12')!;
    assert.equal(inv.total.toDecimalString(), '125.00', 'fatura fechada mantém o que já foi cobrado');
    const jan = invs.find((i) => i.month === '2027-01')!;
    assert.equal(jan.total.toDecimalString(), '-26.00', 'crédito de 40, nova cobrança de 14');
    assert.ok(Money.sum(invs.map((i) => i.outstanding)).equals(L.cardLimit(card.id).used));
  });

  test('estorno parcial vira crédito na fatura aberta', () => {
    const { L, card, buy } = setup();
    const r = buy('2026-11-05', '200');
    L.execute({ type: 'reversal', entryId: r.entries[0].id, date: date('2026-11-20'), amount: R('30'), reason: 'item devolvido' }, { idempotencyKey: k() });
    assert.equal(L.invoices(card.id, date('2026-11-20')).at(-1)!.total.toDecimalString(), '170.00');
  });

  test('compra corrigida só por compra no cartão; pagamento não se edita', () => {
    const { L, nu, card, buy, ali } = setup();
    const r = buy('2026-11-05', '10');
    assert.equal(code(() => L.execute({ type: 'correction', entryId: r.entries[0].id, reason: 'x', replacement: { type: 'expense', accountId: nu.id, date: date('2026-11-05'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: ali.id, amount: R('10') }] } }, { idempotencyKey: k() })), 'CORRECT_KIND');
    const p = L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: nu.id, amount: R('10'), date: date('2026-12-10') }, { idempotencyKey: k() });
    assert.equal(code(() => L.execute({ type: 'correction', entryId: p.entries[0].id, reason: 'x', replacement: { type: 'expense', accountId: nu.id, date: date('2026-11-05'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: ali.id, amount: R('10') }] } }, { idempotencyKey: k() })), 'CORRECT_PAYMENT');
  });
});

describe('vários cartões e validações', () => {
  test('cada cartão com seu limite; validações de cadastro', () => {
    const { L, nu, buy, card } = setup();
    const it = L.createCard({ name: 'Itaú', limit: R('1000'), closingDay: 25, dueDay: 5, paymentAccountId: nu.id });
    L.execute({ type: 'card_purchase', cardId: it.id, date: date('2026-11-24'), description: 'x', installments: 2, splits: [{ categoryId: L.listCategories()[0].id, amount: R('300') }] }, { idempotencyKey: k() });
    buy('2026-11-05', '100');
    assert.equal(L.cardLimit(it.id).available.toDecimalString(), '700.00');
    assert.equal(L.cardLimit(card.id).available.toDecimalString(), '2900.00');
    assert.equal(L.netWorth().liabilities.toDecimalString(), '400.00');
    assert.equal(code(() => L.createCard({ name: 'x', limit: R('0'), closingDay: 1, dueDay: 8, paymentAccountId: nu.id })), 'LIMIT');
    assert.equal(code(() => L.createCard({ name: 'x', limit: R('1'), closingDay: 32, dueDay: 8, paymentAccountId: nu.id })), 'CARD_DAY');
    assert.equal(code(() => L.createCard({ name: 'x', limit: R('1'), closingDay: 8, dueDay: 8, paymentAccountId: nu.id })), 'CARD_DAY');
    assert.equal(code(() => L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-05'), description: 'x', installments: 0, splits: [{ categoryId: L.listCategories()[0].id, amount: R('3') }] }, { idempotencyKey: k() })), 'INSTALLMENTS');
  });

  test('patrimônio considera a dívida do cartão na hora da compra', () => {
    const { L, buy } = setup();
    const before = L.netWorth().netWorth;
    buy('2026-11-05', '250');
    assert.ok(L.netWorth().netWorth.equals(before.sub(R('250'))));
  });
});
