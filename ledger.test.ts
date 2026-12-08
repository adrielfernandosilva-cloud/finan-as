/**
 * Testes financeiros obrigatórios do M1 (seção 14 da especificação):
 * saldo inicial, receita, despesa, Pix, débito, transferência própria,
 * estorno, duplicidade, subcategorias, patrimônio líquido.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, FinancialLedger, Money, competence, date } from '../src/index.ts';

const R = (s: string) => Money.parse(s);
let k = 0;
const key = () => `k-${++k}`;

function setup() {
  const L = new FinancialLedger();
  const nubank = L.openAccount({ name: 'Nubank', type: 'checking' });
  const itau = L.openAccount({ name: 'Itaú', type: 'checking' });
  const carteira = L.openAccount({ name: 'Carteira', type: 'cash' });
  const poupanca = L.openAccount({ name: 'Poupança', type: 'savings' });
  const salario = L.createCategory({ name: 'Salário', kind: 'income' });
  const alimentacao = L.createCategory({ name: 'Alimentação', kind: 'expense' });
  const mercado = L.createCategory({ name: 'Mercado', kind: 'expense', parentId: alimentacao.id });
  const restaurante = L.createCategory({ name: 'Restaurante', kind: 'expense', parentId: alimentacao.id });
  const moradia = L.createCategory({ name: 'Moradia', kind: 'expense' });
  const aluguel = L.createCategory({ name: 'Aluguel', kind: 'expense', parentId: moradia.id });
  return { L, nubank, itau, carteira, poupanca, salario, alimentacao, mercado, restaurante, moradia, aluguel };
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
  assert.fail('esperava DomainError');
}

describe('saldo inicial', () => {
  test('vira saldo da conta e patrimônio, mas não receita', () => {
    const { L, nubank } = setup();
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('5200'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(L.balance(nubank.id).format(), 'R$ 5.200,00');
    assert.ok(L.monthlyResult(competence('2026-11')).income.isZero());
    assert.equal(L.netWorth().netWorth.format(), 'R$ 5.200,00');
  });

  test('só um por conta e não pode ser posterior a movimentações', () => {
    const { L, nubank, salario } = setup();
    L.execute({ type: 'income', accountId: nubank.id, date: date('2026-11-05'), description: 'Sal', splits: [{ categoryId: salario.id, amount: R('100') }] }, { idempotencyKey: key() });
    assert.equal(code(() => L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1'), date: date('2026-11-10') }, { idempotencyKey: key() })), 'OPENING_AFTER_MOVEMENTS');
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(code(() => L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('2'), date: date('2026-10-01') }, { idempotencyKey: key() })), 'OPENING_EXISTS');
    assert.equal(code(() => L.execute({ type: 'income', accountId: nubank.id, date: date('2026-10-31'), description: 'x', splits: [{ categoryId: salario.id, amount: R('1') }] }, { idempotencyKey: key() })), 'BEFORE_OPENING');
  });

  test('saldo inicial não pode ser estornado', () => {
    const { L, nubank } = setup();
    const { entries } = L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('100'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(code(() => L.execute({ type: 'reversal', entryId: entries[0].id, date: date('2026-11-02'), reason: 'x' }, { idempotencyKey: key() })), 'REVERSE_OPENING');
  });

  test('aceita saldo negativo (cheque especial)', () => {
    const { L, itau } = setup();
    L.execute({ type: 'opening_balance', accountId: itau.id, amount: R('-300'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(L.balance(itau.id).format(), '-R$ 300,00');
  });
});

describe('receitas e despesas', () => {
  test('receita, Pix, débito e dinheiro: saldo, resultado e patrimônio conciliam', () => {
    const { L, nubank, carteira, salario, mercado, restaurante, aluguel } = setup();
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1000'), date: date('2026-11-01') }, { idempotencyKey: key() });
    L.execute({ type: 'income', accountId: nubank.id, date: date('2026-11-05'), description: 'Salário', splits: [{ categoryId: salario.id, amount: R('6000') }] }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-06'), description: 'Aluguel', paymentMethod: 'pix', splits: [{ categoryId: aluguel.id, amount: R('2000') }] }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-07'), description: 'Mercado', paymentMethod: 'debit', splits: [{ categoryId: mercado.id, amount: R('432.17') }] }, { idempotencyKey: key() });
    L.execute({ type: 'transfer', fromAccountId: nubank.id, toAccountId: carteira.id, amount: R('200'), date: date('2026-11-08') }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: carteira.id, date: date('2026-11-08'), description: 'Almoço', paymentMethod: 'cash', splits: [{ categoryId: restaurante.id, amount: R('45.90') }] }, { idempotencyKey: key() });

    assert.equal(L.balance(nubank.id).toDecimalString(), '4367.83');
    assert.equal(L.balance(carteira.id).toDecimalString(), '154.10');
    const r = L.monthlyResult(competence('2026-11'));
    assert.equal(r.income.toDecimalString(), '6000.00');
    assert.equal(r.expense.toDecimalString(), '2478.07');
    assert.equal(r.result.toDecimalString(), '3521.93');
    // Conciliação: patrimônio = abertura + resultado
    assert.ok(L.netWorth().netWorth.equals(R('1000').add(r.result)));
    assert.ok(L.trialBalance().isZero());
  });

  test('divisão em múltiplas categorias gera uma saída de caixa', () => {
    const { L, nubank, mercado, restaurante } = setup();
    const { entries } = L.execute({
      type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'Atacadão', paymentMethod: 'debit',
      splits: [{ categoryId: mercado.id, amount: R('300') }, { categoryId: restaurante.id, amount: R('50') }],
    }, { idempotencyKey: key() });
    assert.equal(entries.length, 1);
    assert.equal(L.balance(nubank.id).toDecimalString(), '-350.00');
  });

  test('validações: categoria do tipo errado, arquivada, repetida, valor não positivo', () => {
    const { L, nubank, salario, mercado } = setup();
    const base = { type: 'expense' as const, accountId: nubank.id, date: date('2026-11-10'), description: 'x', paymentMethod: 'pix' as const };
    assert.equal(code(() => L.execute({ ...base, splits: [{ categoryId: salario.id, amount: R('1') }] }, { idempotencyKey: key() })), 'CATEGORY_KIND');
    assert.equal(code(() => L.execute({ ...base, splits: [{ categoryId: mercado.id, amount: R('0') }] }, { idempotencyKey: key() })), 'NON_POSITIVE');
    assert.equal(code(() => L.execute({ ...base, splits: [{ categoryId: mercado.id, amount: R('-5') }] }, { idempotencyKey: key() })), 'NON_POSITIVE');
    assert.equal(code(() => L.execute({ ...base, splits: [{ categoryId: mercado.id, amount: R('1') }, { categoryId: mercado.id, amount: R('1') }] }, { idempotencyKey: key() })), 'DUPLICATE_SPLIT');
    assert.ok(L.trialBalance().isZero());
    assert.equal(L.listEntries().length, 0, 'nada gravado em comandos rejeitados');
  });

  test('competência diferente da data: resultado por competência x caixa', () => {
    const { L, nubank, salario } = setup();
    // Salário de novembro pago em 05/12
    L.execute({ type: 'income', accountId: nubank.id, date: date('2026-12-05'), competence: competence('2026-11'), description: 'Salário nov', splits: [{ categoryId: salario.id, amount: R('6000') }] }, { idempotencyKey: key() });
    assert.equal(L.monthlyResult(competence('2026-11'), 'competence').income.toDecimalString(), '6000.00');
    assert.ok(L.monthlyResult(competence('2026-11'), 'cash').income.isZero());
    assert.equal(L.monthlyResult(competence('2026-12'), 'cash').income.toDecimalString(), '6000.00');
    assert.ok(L.balance(nubank.id, date('2026-11-30')).isZero(), 'saldo real só muda quando o dinheiro entra');
  });
});

describe('transferência própria', () => {
  test('não gera receita nem despesa e é neutra no consolidado', () => {
    const { L, nubank, itau } = setup();
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1000'), date: date('2026-11-01') }, { idempotencyKey: key() });
    const antes = L.consolidatedBalance();
    const pl = L.netWorth().netWorth;
    L.execute({ type: 'transfer', fromAccountId: nubank.id, toAccountId: itau.id, amount: R('400'), date: date('2026-11-02') }, { idempotencyKey: key() });
    assert.equal(L.balance(nubank.id).toDecimalString(), '600.00');
    assert.equal(L.balance(itau.id).toDecimalString(), '400.00');
    assert.ok(L.consolidatedBalance().equals(antes));
    assert.ok(L.netWorth().netWorth.equals(pl));
    const r = L.monthlyResult(competence('2026-11'));
    assert.ok(r.income.isZero() && r.expense.isZero());
  });

  test('mesma conta é rejeitada', () => {
    const { L, nubank } = setup();
    assert.equal(code(() => L.execute({ type: 'transfer', fromAccountId: nubank.id, toAccountId: nubank.id, amount: R('1'), date: date('2026-11-02') }, { idempotencyKey: key() })), 'SAME_ACCOUNT');
  });

  test('para conta fora da visão consolidada altera o consolidado (comportamento esperado)', () => {
    const { L, nubank } = setup();
    const reserva = L.openAccount({ name: 'Conta da reserva', type: 'checking', includeInConsolidated: false });
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1000'), date: date('2026-11-01') }, { idempotencyKey: key() });
    L.execute({ type: 'transfer', fromAccountId: nubank.id, toAccountId: reserva.id, amount: R('300'), date: date('2026-11-02') }, { idempotencyKey: key() });
    assert.equal(L.consolidatedBalance().toDecimalString(), '700.00');
    assert.equal(L.netWorth().netWorth.toDecimalString(), '1000.00', 'patrimônio não muda');
  });

  test('saldo disponível exclui poupança por padrão', () => {
    const { L, nubank, poupanca } = setup();
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('1000'), date: date('2026-11-01') }, { idempotencyKey: key() });
    L.execute({ type: 'opening_balance', accountId: poupanca.id, amount: R('5000'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(L.consolidatedBalance().toDecimalString(), '6000.00');
    assert.equal(L.consolidatedBalance(undefined, { onlyAvailable: true }).toDecimalString(), '1000.00');
  });
});

describe('estorno e correção', () => {
  test('estorno total devolve saldo e consumo no mês do estorno', () => {
    const { L, nubank, mercado } = setup();
    const { entries } = L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-28'), description: 'Compra', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('120') }] }, { idempotencyKey: key() });
    L.execute({ type: 'reversal', entryId: entries[0].id, date: date('2026-12-02'), reason: 'devolução' }, { idempotencyKey: key() });
    assert.ok(L.balance(nubank.id).isZero());
    assert.equal(L.monthlyResult(competence('2026-11')).expense.toDecimalString(), '120.00', 'novembro preservado');
    assert.equal(L.monthlyResult(competence('2026-12')).expense.toDecimalString(), '-120.00', 'devolve consumo em dezembro');
    assert.equal(L.listEntries().length, 2, 'original intacto + estorno');
  });

  test('estornos parciais não ultrapassam o original e respeitam a divisão por categoria', () => {
    const { L, nubank, mercado, restaurante } = setup();
    const { entries } = L.execute({
      type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'Split', paymentMethod: 'debit',
      splits: [{ categoryId: mercado.id, amount: R('66.67') }, { categoryId: restaurante.id, amount: R('33.33') }],
    }, { idempotencyKey: key() });
    const id = entries[0].id;
    L.execute({ type: 'reversal', entryId: id, date: date('2026-11-11'), amount: R('10'), reason: 'parcial' }, { idempotencyKey: key() });
    L.execute({ type: 'reversal', entryId: id, date: date('2026-11-12'), amount: R('0.01'), reason: 'centavo' }, { idempotencyKey: key() });
    assert.equal(L.reversedAmount(id).toDecimalString(), '10.01');
    assert.equal(code(() => L.execute({ type: 'reversal', entryId: id, date: date('2026-11-13'), amount: R('90'), reason: 'demais' }, { idempotencyKey: key() })), 'REVERSAL_EXCEEDS');
    L.execute({ type: 'reversal', entryId: id, date: date('2026-11-13'), reason: 'resto' }, { idempotencyKey: key() });
    assert.ok(L.balance(nubank.id).isZero());
    const s = L.spendingByCategory(competence('2026-11'));
    assert.ok(s.get(mercado.id)!.own.isZero());
    assert.ok(s.get(restaurante.id)!.own.isZero());
    assert.ok(L.trialBalance().isZero());
  });

  test('estorno de estorno é proibido', () => {
    const { L, nubank, mercado } = setup();
    const { entries } = L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('10') }] }, { idempotencyKey: key() });
    const rev = L.execute({ type: 'reversal', entryId: entries[0].id, date: date('2026-11-10'), reason: 'r' }, { idempotencyKey: key() });
    assert.equal(code(() => L.execute({ type: 'reversal', entryId: rev.entries[0].id, date: date('2026-11-11'), reason: 'r' }, { idempotencyKey: key() })), 'REVERSE_REVERSAL');
  });

  test('correção anula o original na mesma competência e grava o novo, com rastreabilidade', () => {
    const { L, nubank, itau, mercado } = setup();
    const { entries } = L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'Mercado', paymentMethod: 'debit', splits: [{ categoryId: mercado.id, amount: R('100') }] }, { idempotencyKey: key() });
    const fix = L.execute({
      type: 'correction', entryId: entries[0].id, reason: 'valor e conta errados',
      replacement: { type: 'expense', accountId: itau.id, date: date('2026-11-10'), description: 'Mercado', paymentMethod: 'debit', splits: [{ categoryId: mercado.id, amount: R('85.40') }] },
    }, { idempotencyKey: key() });
    assert.equal(fix.entries.length, 2);
    assert.equal(fix.entries[0].reversesEntryId, entries[0].id);
    assert.ok(L.balance(nubank.id).isZero());
    assert.equal(L.balance(itau.id).toDecimalString(), '-85.40');
    assert.equal(L.monthlyResult(competence('2026-11')).expense.toDecimalString(), '85.40');
    assert.ok(Object.isFrozen(entries[0]), 'lançamento confirmado é imutável');
    assert.ok(L.audit.some((a) => a.action === 'correction'));
  });
});

describe('duplicidade e idempotência', () => {
  test('mesma chave devolve o resultado original sem gravar de novo', () => {
    const { L, nubank, mercado } = setup();
    const cmd = { type: 'expense' as const, accountId: nubank.id, date: date('2026-11-10'), description: 'x', paymentMethod: 'pix' as const, splits: [{ categoryId: mercado.id, amount: R('10') }] };
    const a = L.execute(cmd, { idempotencyKey: 'toque-duplo' });
    const b = L.execute({ ...cmd, splits: [{ categoryId: mercado.id, amount: R('10.00') }] }, { idempotencyKey: 'toque-duplo' });
    assert.equal(b.replayed, true);
    assert.equal(a.event.id, b.event.id);
    assert.equal(L.listEntries().length, 1);
    assert.equal(L.balance(nubank.id).toDecimalString(), '-10.00');
  });

  test('mesma chave com conteúdo diferente é recusada', () => {
    const { L, nubank, mercado } = setup();
    const cmd = { type: 'expense' as const, accountId: nubank.id, date: date('2026-11-10'), description: 'x', paymentMethod: 'pix' as const, splits: [{ categoryId: mercado.id, amount: R('10') }] };
    L.execute(cmd, { idempotencyKey: 'k' });
    assert.equal(code(() => L.execute({ ...cmd, splits: [{ categoryId: mercado.id, amount: R('11') }] }, { idempotencyKey: 'k' })), 'IDEMPOTENCY_CONFLICT');
  });
});

describe('categorias e subcategorias', () => {
  test('pai soma as filhas uma única vez', () => {
    const { L, nubank, alimentacao, mercado, restaurante } = setup();
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'a', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('300') }] }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-11'), description: 'b', paymentMethod: 'pix', splits: [{ categoryId: restaurante.id, amount: R('80') }] }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-12'), description: 'c', paymentMethod: 'pix', splits: [{ categoryId: alimentacao.id, amount: R('20') }] }, { idempotencyKey: key() });
    const s = L.spendingByCategory(competence('2026-11'));
    assert.equal(s.get(alimentacao.id)!.total.toDecimalString(), '400.00');
    assert.equal(s.get(alimentacao.id)!.own.toDecimalString(), '20.00');
    assert.equal(s.get(mercado.id)!.total.toDecimalString(), '300.00');
    // Soma das categorias de topo = despesa do mês (sem dupla contagem)
    const topo = [...s.entries()].filter(([id]) => !L.listCategories().find((c) => c.id === id)!.parentId);
    assert.ok(Money.sum(topo.map(([, v]) => v.total)).equals(L.monthlyResult(competence('2026-11')).expense));
  });

  test('categoria usada é arquivada, não apagada; renomear preserva histórico', () => {
    const { L, nubank, mercado, restaurante } = setup();
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-10'), description: 'a', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('10') }] }, { idempotencyKey: key() });
    L.updateCategory(mercado.id, { name: 'Supermercado' });
    assert.equal(L.deleteCategory(mercado.id), 'archived');
    assert.equal(L.deleteCategory(restaurante.id), 'deleted');
    assert.equal(L.spendingByCategory(competence('2026-11')).get(mercado.id)!.own.toDecimalString(), '10.00');
    assert.equal(code(() => L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-11'), description: 'b', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('1') }] }, { idempotencyKey: key() })), 'CATEGORY_ARCHIVED');
  });

  test('no máximo dois níveis', () => {
    const { L, mercado } = setup();
    assert.equal(code(() => L.createCategory({ name: 'Hortifruti', kind: 'expense', parentId: mercado.id })), 'CATEGORY_DEPTH');
  });
});

describe('contas', () => {
  test('conta com saldo não pode ser desativada; inativa não aceita lançamentos', () => {
    const { L, nubank, itau, mercado } = setup();
    L.execute({ type: 'opening_balance', accountId: itau.id, amount: R('50'), date: date('2026-11-01') }, { idempotencyKey: key() });
    assert.equal(code(() => L.deactivateAccount(itau.id)), 'ACCOUNT_HAS_BALANCE');
    L.execute({ type: 'transfer', fromAccountId: itau.id, toAccountId: nubank.id, amount: R('50'), date: date('2026-11-02') }, { idempotencyKey: key() });
    L.deactivateAccount(itau.id);
    assert.equal(code(() => L.execute({ type: 'expense', accountId: itau.id, date: date('2026-11-03'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('1') }] }, { idempotencyKey: key() })), 'ACCOUNT_INACTIVE');
  });

  test('saldo diário real é acumulativo', () => {
    const { L, nubank, mercado, salario } = setup();
    L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('5200'), date: date('2026-11-01') }, { idempotencyKey: key() });
    L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-02'), description: 'a', paymentMethod: 'pix', splits: [{ categoryId: mercado.id, amount: R('250') }] }, { idempotencyKey: key() });
    L.execute({ type: 'income', accountId: nubank.id, date: date('2026-11-05'), description: 'b', splits: [{ categoryId: salario.id, amount: R('300') }] }, { idempotencyKey: key() });
    const days = L.dailyRealBalances(competence('2026-11'), nubank.id);
    assert.equal(days.length, 30);
    assert.deepEqual(days.slice(0, 5).map((d) => d.balance.toDecimalString()), ['5200.00', '4950.00', '4950.00', '4950.00', '5250.00']);
    for (let i = 1; i < days.length; i++) {
      const moved = L.balance(nubank.id, days[i].date).sub(L.balance(nubank.id, days[i - 1].date));
      assert.ok(days[i].balance.equals(days[i - 1].balance.add(moved)));
    }
  });
});
