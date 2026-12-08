import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Money, addMonths, date, nextBusinessDay } from '../src/index.ts';

test('parse aceita formatos comuns e nunca usa float', () => {
  assert.equal(Money.parse('1234.56').cents, 123456n);
  assert.equal(Money.parse('1.234,56').cents, 123456n);
  assert.equal(Money.parse('R$ 0,1').cents, 10n);
  assert.equal(Money.parse('-10').cents, -1000n);
  assert.throws(() => Money.parse('1.234.5'));
  assert.throws(() => Money.parse('10.555'));
});

test('0,1 + 0,2 = 0,3 exatamente', () => {
  assert.ok(Money.parse('0.1').add(Money.parse('0.2')).equals(Money.parse('0.3')));
});

test('formatação brasileira', () => {
  assert.equal(Money.parse('1234567.8').format(), 'R$ 1.234.567,80');
  assert.equal(Money.parse('-5').format(), '-R$ 5,00');
});

test('parcelas somam o total, diferença na primeira', () => {
  const parts = Money.parse('100').allocate(3);
  assert.deepEqual(parts.map((p) => p.toDecimalString()), ['33.34', '33.33', '33.33']);
  assert.ok(Money.sum(parts).equals(Money.parse('100')));
  for (let n = 1; n <= 24; n++) {
    for (const v of ['0.01', '999.99', '1234.57', '7']) {
      assert.ok(Money.sum(Money.parse(v).allocate(n)).equals(Money.parse(v)), `${v} / ${n}`);
    }
  }
});

test('moedas diferentes não se misturam', () => {
  assert.throws(() => Money.parse('1').add(Money.parse('1', 'USD')));
});

test('datas: fim de mês e dia útil', () => {
  assert.equal(addMonths(date('2026-01-31'), 1), '2026-02-28');
  assert.equal(addMonths(date('2024-01-31'), 1), '2024-02-29');
  // 2026-11-28 é sábado; 30/11 segunda
  assert.equal(nextBusinessDay(date('2026-11-28'), new Set()), '2026-11-30');
  // 2026-12-25 sexta (Natal) → segunda 28
  assert.equal(nextBusinessDay(date('2026-12-25'), new Set(['2026-12-25'])), '2026-12-28');
  assert.throws(() => date('2026-02-30'));
});
