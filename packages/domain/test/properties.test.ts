/**
 * Testes de propriedade: milhares de sequências aleatórias de eventos,
 * verificando invariantes que nunca podem quebrar.
 * Gerador determinístico (semente fixa) para que falhas sejam reproduzíveis.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, FinancialLedger, Money, addDays, competenceOf, date, type LocalDate } from '../src/index.ts';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('invariantes do razão em 300 históricos aleatórios de 60 eventos', () => {
  for (let run = 0; run < 300; run++) {
    const rand = rng(1000 + run);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const money = () => Money.fromCents(BigInt(1 + Math.floor(rand() * 500000)));

    const L = new FinancialLedger();
    const accs = [
      L.openAccount({ name: 'A', type: 'checking' }),
      L.openAccount({ name: 'B', type: 'savings' }),
      L.openAccount({ name: 'C', type: 'cash' }),
      L.openAccount({ name: 'Fora', type: 'checking', includeInConsolidated: false }),
    ];
    const inc = L.createCategory({ name: 'Rec', kind: 'income' });
    const pai = L.createCategory({ name: 'Pai', kind: 'expense' });
    const exps = [pai, L.createCategory({ name: 'F1', kind: 'expense', parentId: pai.id }), L.createCategory({ name: 'Solta', kind: 'expense' })];

    let opening = Money.zero();
    let day: LocalDate = date('2026-01-01');
    for (const a of accs) {
      const amt = rand() < 0.2 ? money().neg() : money();
      L.execute({ type: 'opening_balance', accountId: a.id, amount: amt, date: day }, { idempotencyKey: `o-${a.id}` });
      opening = opening.add(amt);
    }

    const keys: string[] = [];
    for (let i = 0; i < 60; i++) {
      day = addDays(day, Math.floor(rand() * 4));
      const kind = rand();
      const idk = rand() < 0.1 && keys.length ? pick(keys) : `e-${run}-${i}`;
      keys.push(idk);
      const entries = [...L.listEntries()];
      try {
        if (kind < 0.25) {
          L.execute({ type: 'income', accountId: pick(accs).id, date: day, description: 'r', splits: [{ categoryId: inc.id, amount: money() }] }, { idempotencyKey: idk });
        } else if (kind < 0.6) {
          const a = pick(exps), b = pick(exps.filter((x) => x !== a));
          const splits = rand() < 0.3 ? [{ categoryId: a.id, amount: money() }, { categoryId: b.id, amount: money() }] : [{ categoryId: a.id, amount: money() }];
          L.execute({ type: 'expense', accountId: pick(accs).id, date: day, description: 'd', paymentMethod: 'pix', splits }, { idempotencyKey: idk });
        } else if (kind < 0.85) {
          const from = pick(accs), to = pick(accs.filter((x) => x !== from));
          L.execute({ type: 'transfer', fromAccountId: from.id, toAccountId: to.id, amount: money(), date: day }, { idempotencyKey: idk });
        } else if (entries.length) {
          const target = pick(entries);
          const partial = rand() < 0.5 ? Money.fromCents(BigInt(1 + Math.floor(rand() * 20000))) : undefined;
          if (rand() < 0.3) L.execute({ type: 'void', entryId: target.id, reason: 'v' }, { idempotencyKey: idk });
          else L.execute({ type: 'reversal', entryId: target.id, date: day, amount: partial, reason: 'p' }, { idempotencyKey: idk });
        }
      } catch (e) {
        if (!(e instanceof DomainError)) throw e; // regra de negócio recusou: aceitável
      }

      // Invariantes após cada passo
      assert.ok(L.trialBalance().isZero(), `razão desbalanceado run=${run} i=${i}`);
      for (const e of L.listEntries()) {
        const s = Money.sum(e.lines.map((l) => l.amount));
        assert.ok(s.isZero(), 'lançamento desbalanceado');
        if (!e.reversesEntryId) {
          // Estornos nunca excedem o original
          const orig = Money.sum(e.lines.filter((l) => l.amount.isPositive()).map((l) => l.amount));
          assert.ok(L.reversedAmount(e.id).compare(orig) <= 0, 'estorno excedeu o original');
        }
      }
    }

    // Conciliação global: patrimônio = aberturas + resultado acumulado (transferências neutras)
    const months = new Set(L.listEntries().map((e) => e.competence));
    let result = Money.zero();
    for (const m of months) result = result.add(L.monthlyResult(m).result);
    assert.ok(L.netWorth().netWorth.equals(opening.add(result)), `PL não concilia run=${run}`);

    // Resultado por caixa e por competência somam o mesmo no total
    const cashMonths = new Set(L.listEntries().map((e) => competenceOf(e.settlementDate)));
    let cash = Money.zero();
    for (const m of cashMonths) cash = cash.add(L.monthlyResult(m, 'cash').result);
    assert.ok(cash.equals(result));

    // Saldo por conta soma o patrimônio (só há ativos no M1)
    const sumAccounts = Money.sum(accs.map((a) => L.balance(a.id)));
    assert.ok(sumAccounts.equals(L.netWorth().assets));

    // Idempotência: um evento por chave
    const evKeys = L.listEvents().map((e) => e.idempotencyKey);
    assert.equal(new Set(evKeys).size, evKeys.length);
  }
});

test('cartões: invariantes em 200 históricos aleatórios', () => {
  for (let run = 0; run < 200; run++) {
    const rand = rng(9000 + run);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const money = (max = 200000) => Money.fromCents(BigInt(1 + Math.floor(rand() * max)));
    const L = new FinancialLedger();
    const acc = L.openAccount({ name: 'A', type: 'checking' });
    L.execute({ type: 'opening_balance', accountId: acc.id, amount: Money.parse('100000'), date: date('2026-01-01') }, { idempotencyKey: 'o' });
    const cat = L.createCategory({ name: 'C', kind: 'expense' });
    const cards = [
      L.createCard({ name: 'X', limit: Money.parse('50000'), closingDay: [1, 3, 8, 15, 20, 28, 31][Math.floor(rand() * 7)], dueDay: 10, paymentAccountId: acc.id }),
      L.createCard({ name: 'Y', limit: Money.parse('50000'), closingDay: 25, dueDay: 5, paymentAccountId: acc.id }),
    ];
    let day: LocalDate = date('2026-02-01');
    for (let i = 0; i < 50; i++) {
      day = addDays(day, Math.floor(rand() * 6));
      const card = pick(cards);
      const r = rand();
      try {
        if (r < 0.45) {
          L.execute({ type: 'card_purchase', cardId: card.id, date: day, description: 'p', installments: pick([1, 1, 2, 3, 6, 12]), splits: [{ categoryId: cat.id, amount: money() }] }, { idempotencyKey: `p${run}-${i}` });
        } else if (r < 0.75) {
          const inv = L.invoices(card.id, day).filter((v) => v.outstanding.isPositive() && v.status !== 'carried' && v.status !== 'future');
          if (inv.length) {
            const v = pick(inv);
            const amt = rand() < 0.7 ? v.outstanding : Money.fromCents(1n + BigInt(Math.floor(Number(v.outstanding.cents) * rand())));
            L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: v.month, fromAccountId: acc.id, amount: amt.compare(v.outstanding) > 0 ? v.outstanding : amt, date: day }, { idempotencyKey: `y${run}-${i}` });
          }
        } else if (r < 0.88) {
          const plans = L.listPlans().filter((p) => L.reversedAmount(p.id).compare(p.total) < 0);
          if (plans.length) {
            const p = pick(plans);
            L.execute({ type: 'reversal', entryId: p.id, date: day, amount: rand() < 0.5 ? undefined : Money.fromCents(1n + BigInt(Math.floor(rand() * 5000))), reason: 'r' }, { idempotencyKey: `r${run}-${i}` });
          }
        } else {
          const plans = L.listPlans().filter((p) => L.reversedAmount(p.id).isZero());
          if (plans.length) {
            const p = pick(plans);
            L.execute({ type: 'correction', entryId: p.id, reason: 'e', effectiveDate: day, replacement: { type: 'card_purchase', cardId: p.cardId, date: p.purchaseDate, description: 'e', installments: pick([1, 2, 4]), splits: [{ categoryId: cat.id, amount: money() }] } }, { idempotencyKey: `e${run}-${i}` });
          }
        }
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
      }
      assert.ok(L.trialBalance().isZero());
      for (const c of cards) {
        const invs = L.invoices(c.id, day);
        const owed = Money.sum(invs.map((v) => v.outstanding));
        assert.ok(owed.equals(L.cardLimit(c.id).used), `dívida ≠ faturas run=${run} i=${i}`);
        for (const v of invs) if (v.status === 'carried') assert.ok(v.outstanding.isZero());
      }
      const flows = Money.sum(L.plannedCashFlows(day).map((f) => f.amount));
      const positive = Money.sum(cards.flatMap((c) => L.invoices(c.id, day).filter((v) => v.outstanding.isPositive()).map((v) => v.outstanding)));
      assert.ok(flows.neg().equals(positive), 'previsão = saldo das faturas a pagar');
    }
    // Compras não tocam a conta: saldo = abertura − pagamentos líquidos
    const paid = Money.sum(L.listCardPayments().map((p) => p.amount.sub(L.reversedAmount(p.entryId))));
    assert.ok(L.balance(acc.id).equals(Money.parse('100000').sub(paid)));
    for (const p of L.listPlans()) assert.ok(Money.sum(p.items.map((i) => i.amount)).equals(p.total));
  }
});
