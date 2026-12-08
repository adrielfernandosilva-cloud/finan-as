/** Excluir lançamento: some do resultado como se não tivesse existido, mas fica no histórico. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, FinancialLedger, Money, competence, date, parseCsv, planImport } from '../src/index.ts';

const R = (s: string) => Money.parse(s);
let n = 0;
const k = () => `v${++n}`;
const code = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof DomainError) return e.code; throw e; } assert.fail('esperava erro'); };

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  const it = L.openAccount({ name: 'Itaú', type: 'checking' });
  const op = L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('1000'), date: date('2026-10-01') }, { idempotencyKey: k() });
  const mer = L.createCategory({ name: 'Mercado', kind: 'expense' });
  return { L, nu, it, mer, op };
}

test('excluir despesa de outubro em dezembro: outubro volta ao que era, dezembro não muda', () => {
  const { L, nu, mer } = setup();
  const r = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-10-10'), description: 'Mercado', paymentMethod: 'pix', splits: [{ categoryId: mer.id, amount: R('100') }] }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: r.entries[0].id, reason: 'lançado por engano' }, { idempotencyKey: k() });
  assert.equal(L.balance(nu.id).toDecimalString(), '1000.00');
  assert.equal(L.balance(nu.id, date('2026-10-10')).toDecimalString(), '1000.00', 'saldo daquele dia também volta');
  assert.ok(L.monthlyResult(competence('2026-10')).expense.isZero());
  assert.ok(L.monthlyResult(competence('2026-12')).expense.isZero());
  assert.ok(L.isVoided(r.entries[0].id));
  assert.equal(L.listEntries().length, 3, 'original e anulação ficam no razão');
  assert.ok(L.audit.some((a) => a.action === 'void'));
  assert.equal(code(() => L.execute({ type: 'void', entryId: r.entries[0].id, reason: 'de novo' }, { idempotencyKey: k() })), 'REVERSAL_EXCEEDS');
});

test('excluir lançamento estornado em parte anula só o que resta', () => {
  const { L, nu, mer } = setup();
  const r = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-10-10'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: mer.id, amount: R('100') }] }, { idempotencyKey: k() });
  L.execute({ type: 'reversal', entryId: r.entries[0].id, date: date('2026-10-20'), amount: R('30'), reason: 'devolução' }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: r.entries[0].id, reason: 'engano' }, { idempotencyKey: k() });
  assert.equal(L.balance(nu.id).toDecimalString(), '1000.00');
  assert.ok(L.trialBalance().isZero());
});

test('excluir transferência e pagamento de fatura', () => {
  const { L, nu, it, mer } = setup();
  const t = L.execute({ type: 'transfer', fromAccountId: nu.id, toAccountId: it.id, amount: R('200'), date: date('2026-10-12') }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: t.entries[0].id, reason: 'x' }, { idempotencyKey: k() });
  assert.equal(L.balance(it.id).toDecimalString(), '0.00');
  const card = L.createCard({ name: 'C', limit: R('1000'), closingDay: 3, dueDay: 10, paymentAccountId: nu.id });
  L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-10-05'), description: 'p', installments: 1, splits: [{ categoryId: mer.id, amount: R('80') }] }, { idempotencyKey: k() });
  const p = L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-11'), fromAccountId: nu.id, amount: R('80'), date: date('2026-11-10') }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: p.entries[0].id, reason: 'pagamento não aconteceu' }, { idempotencyKey: k() });
  const inv = L.invoices(card.id, date('2026-11-10')).find((i) => i.month === '2026-11')!;
  assert.equal(inv.outstanding.toDecimalString(), '80.00', 'fatura volta a ficar a pagar');
  assert.equal(L.balance(nu.id).toDecimalString(), '1000.00');
});

test('o que não se exclui pelo diário', () => {
  const { L, nu, mer, op } = setup();
  assert.equal(code(() => L.execute({ type: 'void', entryId: op.entries[0].id, reason: 'x' }, { idempotencyKey: k() })), 'VOID_OPENING');
  const r = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-10-10'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: mer.id, amount: R('10') }] }, { idempotencyKey: k() });
  const rev = L.execute({ type: 'reversal', entryId: r.entries[0].id, date: date('2026-10-11'), reason: 'x' }, { idempotencyKey: k() });
  assert.equal(code(() => L.execute({ type: 'void', entryId: rev.entries[0].id, reason: 'x' }, { idempotencyKey: k() })), 'VOID_REVERSAL');
  const card = L.createCard({ name: 'C', limit: R('1000'), closingDay: 3, dueDay: 10, paymentAccountId: nu.id });
  const cp = L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-10-05'), description: 'p', installments: 1, splits: [{ categoryId: mer.id, amount: R('8') }] }, { idempotencyKey: k() });
  assert.equal(code(() => L.execute({ type: 'void', entryId: cp.entries[0].id, reason: 'x' }, { idempotencyKey: k() })), 'VOID_CARD');
});

test('importação não concilia com lançamento excluído, mas reconhece estorno comum', () => {
  const { L, nu, mer } = setup();
  const a = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-10-10'), description: 'a', paymentMethod: 'pix', splits: [{ categoryId: mer.id, amount: R('50') }] }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: a.entries[0].id, reason: 'x' }, { idempotencyKey: k() });
  const b = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-10-11'), description: 'b', paymentMethod: 'pix', splits: [{ categoryId: mer.id, amount: R('70') }] }, { idempotencyKey: k() });
  L.execute({ type: 'reversal', entryId: b.entries[0].id, date: date('2026-10-15'), amount: R('20'), reason: 'devolução' }, { idempotencyKey: k() });
  const st = parseCsv('Data,Valor,Identificador,Descrição\n10/10/2026,-50.00,i1,a\n11/10/2026,-70.00,i2,b\n15/10/2026,20.00,i3,estorno b\n');
  assert.deepEqual(planImport(L, nu.id, st).map((r) => r.status), ['new', 'matched', 'matched']);
});
