/** Metas: guardar sem mover dinheiro, sem separar mais do que há na conta, e sem virar "pode gastar". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, FinancialLedger, Money, Planner, date } from '../src/index.ts';

const R = (s: string) => Money.parse(s);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof DomainError) return e.code; throw e; } assert.fail('esperava erro'); };

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  const po = L.openAccount({ name: 'Poupança', type: 'savings' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('3000'), date: date('2026-10-01') }, { idempotencyKey: 'a' });
  L.execute({ type: 'opening_balance', accountId: po.id, amount: R('10000'), date: date('2026-10-01') }, { idempotencyKey: 'b' });
  return { L, nu, po };
}

test('meta com prazo: percentual, quanto falta e quanto guardar por mês', () => {
  const { L, po } = setup();
  const g = L.createGoal({ name: 'Viagem', icon: 'viagem', target: R('12000'), deadline: date('2027-12-04'), accountId: po.id, createdOn: date('2026-12-04') });
  L.moveGoal(g.id, R('3000'), date('2026-12-04'));
  const s = L.goalStatus(g.id, date('2026-12-04'));
  assert.equal(s.pct, 25);
  assert.equal(s.missing.toDecimalString(), '9000.00');
  assert.equal(s.monthsLeft, 12);
  assert.equal(s.monthly.toDecimalString(), '750.00');
  assert.equal(L.balance(po.id).toDecimalString(), '10000.00', 'meta não move dinheiro');
});

test('mês incompleto conta como um mês de aporte; valor mensal arredonda para cima', () => {
  const { L, po } = setup();
  const g = L.createGoal({ name: 'x', target: R('1000'), deadline: date('2027-02-20'), accountId: po.id, createdOn: date('2026-12-04') });
  const s = L.goalStatus(g.id, date('2026-12-04'));
  assert.equal(s.monthsLeft, 3);
  assert.equal(s.monthly.toDecimalString(), '333.34');
});

test('não separa mais do que há na conta, somando todas as metas dela', () => {
  const { L, po } = setup();
  const a = L.createGoal({ name: 'A', target: R('9000'), accountId: po.id, createdOn: date('2026-12-01') });
  const b = L.createGoal({ name: 'B', target: R('9000'), accountId: po.id, createdOn: date('2026-12-01') });
  L.moveGoal(a.id, R('7000'), date('2026-12-01'));
  assert.equal(code(() => L.moveGoal(b.id, R('3000.01'), date('2026-12-01'))), 'GOAL_NO_FUNDS');
  L.moveGoal(b.id, R('3000'), date('2026-12-01'));
  assert.equal(L.allocatedIn(po.id).toDecimalString(), '10000.00');
  assert.equal(code(() => L.moveGoal(a.id, R('-7000.01'), date('2026-12-02'))), 'GOAL_WITHDRAW');
  L.moveGoal(a.id, R('-2000'), date('2026-12-02'));
  assert.equal(L.goalSaved(a.id).toDecimalString(), '5000.00');
});

test('sem prazo: tempo estimado pelo ritmo dos aportes dos últimos 3 meses', () => {
  const { L, po } = setup();
  const g = L.createGoal({ name: 'Reserva', icon: 'reserva', target: R('6000'), accountId: po.id, createdOn: date('2026-09-01') });
  L.moveGoal(g.id, R('500'), date('2026-10-05'));
  L.moveGoal(g.id, R('500'), date('2026-11-05'));
  L.moveGoal(g.id, R('500'), date('2026-12-02'));
  const s = L.goalStatus(g.id, date('2026-12-04'));
  assert.equal(s.pace.toDecimalString(), '500.00');
  assert.equal(s.etaMonths, 9, '4.500 faltando ÷ 500 por mês');
});

test('dinheiro de meta numa conta disponível não entra no "pode gastar"', () => {
  const { L, nu } = setup();
  const none = { savingsGoal: Money.zero(), minBalance: Money.zero() };
  const before = new Planner(L, none).limitFor(date('2026-11-01')).free;
  const g = L.createGoal({ name: 'Presente', icon: 'presente', target: R('900'), accountId: nu.id, createdOn: date('2026-10-01') });
  L.moveGoal(g.id, R('900'), date('2026-10-20'));
  const after = new Planner(L, none).limitFor(date('2026-11-01')).free;
  assert.equal(before.sub(after).toDecimalString(), '900.00');
});

test('encerrar a meta libera o dinheiro; validações', () => {
  const { L, po } = setup();
  const g = L.createGoal({ name: 'Carro', icon: 'carro', target: R('50000'), accountId: po.id, createdOn: date('2026-12-01') });
  L.moveGoal(g.id, R('4000'), date('2026-12-01'));
  L.archiveGoal(g.id, date('2026-12-04'));
  assert.ok(L.allocatedIn(po.id).isZero());
  assert.equal(L.listGoals().length, 0);
  assert.equal(code(() => L.createGoal({ name: 'x', target: R('0'), accountId: po.id, createdOn: date('2026-12-01') })), 'GOAL_TARGET');
  assert.equal(code(() => L.createGoal({ name: 'x', target: R('10'), deadline: date('2026-11-01'), accountId: po.id, createdOn: date('2026-12-01') })), 'GOAL_DEADLINE');
});
