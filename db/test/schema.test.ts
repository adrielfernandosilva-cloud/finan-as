/**
 * Integração com Postgres real: o banco aceita tudo que o motor produz,
 * recusa o que viola as regras mesmo sem passar pelo motor, e os saldos
 * calculados em SQL batem com os do motor.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CdiSeries, FinancialLedger, InvestmentBook, Money, competence, date, isBusinessDay, nextBusinessDayAfter, uuidv7, type CdiPoint } from '../../packages/domain/src/index.ts';
import { ledgerToSql } from '../src/export.ts';
import { available, freshDb, run, tryRun } from './psql.ts';

const R = (s: string) => Money.parse(s);
const skip = !available() && 'Postgres indisponível (defina PGHOST/PGPORT)';

function scenario() {
  const L = new FinancialLedger();
  const nubank = L.openAccount({ name: 'Nubank', type: 'checking' });
  const itau = L.openAccount({ name: "Itaú d'Ouro", type: 'checking' });
  const poup = L.openAccount({ name: 'Poupança', type: 'savings' });
  const sal = L.createCategory({ name: 'Salário', kind: 'income' });
  const ali = L.createCategory({ name: 'Alimentação', kind: 'expense' });
  const mer = L.createCategory({ name: 'Mercado', kind: 'expense', parentId: ali.id });
  const res = L.createCategory({ name: 'Restaurante', kind: 'expense', parentId: ali.id });
  let n = 0;
  const k = () => `k${++n}`;
  L.execute({ type: 'opening_balance', accountId: nubank.id, amount: R('5200'), date: date('2026-11-01') }, { idempotencyKey: k() });
  L.execute({ type: 'opening_balance', accountId: poup.id, amount: R('10000'), date: date('2026-11-01') }, { idempotencyKey: k() });
  L.execute({ type: 'income', accountId: nubank.id, date: date('2026-11-05'), description: 'Salário', splits: [{ categoryId: sal.id, amount: R('6000') }] }, { idempotencyKey: k() });
  const m = L.execute({ type: 'expense', accountId: nubank.id, date: date('2026-11-06'), description: 'Mercado', paymentMethod: 'debit', splits: [{ categoryId: mer.id, amount: R('400.10') }, { categoryId: res.id, amount: R('99.90') }] }, { idempotencyKey: k() });
  L.execute({ type: 'transfer', fromAccountId: nubank.id, toAccountId: itau.id, amount: R('1000'), date: date('2026-11-07') }, { idempotencyKey: k() });
  L.execute({ type: 'reversal', entryId: m.entries[0].id, date: date('2026-11-08'), amount: R('33.33'), reason: 'item devolvido' }, { idempotencyKey: k() });
  const x = L.execute({ type: 'expense', accountId: itau.id, date: date('2026-11-09'), description: 'Errado', paymentMethod: 'pix', splits: [{ categoryId: res.id, amount: R('50') }] }, { idempotencyKey: k() });
  const y = L.execute({ type: 'expense', accountId: itau.id, date: date('2026-11-10'), description: 'Excluir', paymentMethod: 'pix', splits: [{ categoryId: res.id, amount: R('12') }] }, { idempotencyKey: k() });
  L.execute({ type: 'void', entryId: y.entries[0].id, reason: 'engano' }, { idempotencyKey: k() });
  L.execute({ type: 'correction', entryId: x.entries[0].id, reason: 'valor', replacement: { type: 'expense', accountId: itau.id, date: date('2026-11-09'), description: 'Certo', paymentMethod: 'pix', splits: [{ categoryId: res.id, amount: R('45') }] } }, { idempotencyKey: k() });
  return { L, nubank, itau, poup, mer };
}

describe('schema Postgres', { skip }, () => {
  let db: string;
  before(() => {
    db = freshDb('fin_test');
  });

  test('aceita tudo que o motor produz e os saldos SQL batem com o motor', () => {
    const { L, nubank, itau, poup } = scenario();
    run(db, ledgerToSql(L));
    for (const a of [nubank, itau, poup]) {
      const sqlBal = run(db, `SELECT balance FROM v_account_balance WHERE account_id = '${a.id}'`);
      assert.equal(sqlBal, L.balance(a.id).toDecimalString(), a.name);
    }
    const at = run(db, `SELECT account_balance_at('${nubank.id}', '2026-11-05')`);
    assert.equal(at, L.balance(nubank.id, date('2026-11-05')).toDecimalString());
    const r = L.monthlyResult(competence('2026-11'));
    const sqlR = run(db, `SELECT income || '|' || expense FROM v_monthly_result WHERE household_id = '${L.householdId}' AND competence = '2026-11-01'`);
    assert.equal(sqlR, `${r.income.toDecimalString()}|${r.expense.toDecimalString()}`);
    assert.equal(run(db, `SELECT COALESCE(sum(amount),0) FROM journal_line WHERE household_id = '${L.householdId}'`), '0.00');
  });

  function seed() {
    const { L, nubank, mer } = scenario();
    const fresh = new FinancialLedger(); // household novo para isolar cada teste
    const acc = fresh.openAccount({ name: 'X', type: 'checking' });
    const cat = fresh.createCategory({ name: 'Y', kind: 'expense' });
    fresh.execute({ type: 'expense', accountId: acc.id, date: date('2026-11-01'), description: 'z', paymentMethod: 'pix', splits: [{ categoryId: cat.id, amount: R('10') }] }, { idempotencyKey: 'a' });
    run(db, ledgerToSql(fresh));
    const ledgers = Object.fromEntries(fresh.listLedgers().map((l) => [l.system ?? 'acc', l.id]));
    const entry = fresh.listEntries()[0];
    void L; void nubank; void mer;
    return { h: fresh.householdId, ledgers, cat, entry, ev: fresh.listEvents()[0] };
  }

  test('recusa lançamento desbalanceado mesmo inserido direto no banco', () => {
    const { h, ledgers, ev } = seed();
    const e = uuidv7();
    const err = tryRun(db, `BEGIN;
      INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description) VALUES ('${e}', '${h}', '${ev.id}', '2026-11-02', '2026-11-01', '2026-11-02', 'bug');
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e}', '${ledgers.acc}', 100);
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e}', '${ledgers.opening_equity}', -99.99);
      COMMIT;`);
    assert.match(err ?? '', /UNBALANCED/);
  });

  test('recusa lançamento com uma linha só e lançamento sem linhas', () => {
    const { h, ledgers, ev } = seed();
    const e1 = uuidv7(), e2 = uuidv7();
    assert.match(tryRun(db, `BEGIN; INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description) VALUES ('${e1}', '${h}', '${ev.id}', '2026-11-02', '2026-11-01', '2026-11-02', 'x'); COMMIT;`) ?? '', /UNBALANCED/);
    assert.match(tryRun(db, `BEGIN; INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description) VALUES ('${e2}', '${h}', '${ev.id}', '2026-11-02', '2026-11-01', '2026-11-02', 'x');
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e2}', '${ledgers.acc}', 0.01); COMMIT;`) ?? '', /UNBALANCED/);
  });

  test('lançamentos, eventos e auditoria são imutáveis', () => {
    const { entry, ev } = seed();
    assert.match(tryRun(db, `UPDATE journal_entry SET description = 'x' WHERE id = '${entry.id}'`) ?? '', /IMMUTABLE/);
    assert.match(tryRun(db, `DELETE FROM journal_line WHERE entry_id = '${entry.id}'`) ?? '', /IMMUTABLE/);
    assert.match(tryRun(db, `DELETE FROM financial_event WHERE id = '${ev.id}'`) ?? '', /IMMUTABLE/);
  });

  test('chave de idempotência duplicada é recusada', () => {
    const { h, ev } = seed();
    const err = tryRun(db, `INSERT INTO financial_event (id, household_id, type, description, idempotency_key, request_hash) VALUES ('${uuidv7()}', '${h}', 'expense', 'dup', '${ev.idempotencyKey}', 'y')`);
    assert.match(err ?? '', /financial_event_household_id_idempotency_key_key/);
  });

  test('categoria usada não pode ser apagada; hierarquia limitada a dois níveis', () => {
    const { h, cat } = seed();
    assert.match(tryRun(db, `DELETE FROM category WHERE id = '${cat.id}'`) ?? '', /foreign key/);
    const child = uuidv7(), grand = uuidv7();
    run(db, `INSERT INTO category (id, household_id, parent_id, kind, name) VALUES ('${child}', '${h}', '${cat.id}', 'expense', 'Filha')`);
    assert.match(tryRun(db, `INSERT INTO category (id, household_id, parent_id, kind, name) VALUES ('${grand}', '${h}', '${child}', 'expense', 'Neta')`) ?? '', /CATEGORY_DEPTH/);
    assert.match(tryRun(db, `INSERT INTO category (id, household_id, parent_id, kind, name) VALUES ('${uuidv7()}', '${h}', '${cat.id}', 'income', 'Tipo errado')`) ?? '', /CATEGORY_KIND/);
  });

  test('categoria: nome único entre irmãs ativas, cor válida, tipo travado quando usada', () => {
    const { h, cat } = seed();
    const name = (run(db, `SELECT name FROM category WHERE id = '${cat.id}'`) ?? '').trim();
    assert.match(tryRun(db, `INSERT INTO category (id, household_id, kind, name) VALUES ('${uuidv7()}', '${h}', 'expense', upper('${name}'))`) ?? '', /category_unique_name/);
    assert.match(tryRun(db, `INSERT INTO category (id, household_id, kind, name, color) VALUES ('${uuidv7()}', '${h}', 'expense', 'Cor', 'red')`) ?? '', /check constraint/);
    assert.match(tryRun(db, `UPDATE category SET kind = 'income', version = version + 1 WHERE id = '${cat.id}'`) ?? '', /CATEGORY_IN_USE/);
    const free = uuidv7();
    run(db, `INSERT INTO category (id, household_id, kind, name, color) VALUES ('${free}', '${h}', 'expense', 'Livre', '#2b8a3e')`);
    run(db, `UPDATE category SET kind = 'income', version = 2 WHERE id = '${free}'`);
    run(db, `UPDATE category SET archived = true, version = 3 WHERE id = '${free}'`);
    run(db, `INSERT INTO category (id, household_id, kind, name) VALUES ('${uuidv7()}', '${h}', 'income', 'Livre')`);
  });

  test('categoria de receita não pode ir para conta de despesa nem para conta bancária', () => {
    const { h, ledgers, ev } = seed();
    const inc = uuidv7();
    run(db, `INSERT INTO category (id, household_id, kind, name) VALUES ('${inc}', '${h}', 'income', 'Rec')`);
    const e = uuidv7();
    assert.match(tryRun(db, `BEGIN; INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description) VALUES ('${e}', '${h}', '${ev.id}', '2026-11-02', '2026-11-01', '2026-11-02', 'x');
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, category_id, amount) VALUES ('${h}', '${e}', '${ledgers.expense}', '${inc}', 5);
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e}', '${ledgers.acc}', -5); COMMIT;`) ?? '', /CATEGORY_KIND/);
  });

  test('estornos acima do original são recusados pelo banco', () => {
    const { h, ledgers, entry, ev } = seed();
    const rev = (v: string) => {
      const e = uuidv7();
      return `INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description, reverses_entry_id) VALUES ('${e}', '${h}', '${ev.id}', '2026-11-02', '2026-11-01', '2026-11-02', 'est', '${entry.id}');
        INSERT INTO journal_line (household_id, entry_id, ledger_account_id, category_id, amount) VALUES ('${h}', '${e}', '${ledgers.expense}', '${entry.lines[0].categoryId}', -${v});
        INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e}', '${ledgers.acc}', ${v});`;
    };
    assert.equal(tryRun(db, `BEGIN; ${rev('6')} COMMIT;`), null);
    assert.match(tryRun(db, `BEGIN; ${rev('4.01')} COMMIT;`) ?? '', /REVERSAL_EXCEEDS/);
    assert.equal(tryRun(db, `BEGIN; ${rev('4')} COMMIT;`), null);
  });

  test('controle de versão impede sobrescrita silenciosa', () => {
    const { h } = seed();
    const id = run(db, `SELECT id FROM financial_account WHERE household_id = '${h}'`);
    assert.equal(tryRun(db, `UPDATE financial_account SET name = 'A', version = 2 WHERE id = '${id}'`), null);
    assert.match(tryRun(db, `UPDATE financial_account SET name = 'B', version = 2 WHERE id = '${id}'`) ?? '', /VERSION_CONFLICT/);
  });

  test('importação: banco aceita as ligações do motor e recusa a mesma linha do extrato duas vezes', () => {
    const L = new FinancialLedger();
    const acc = L.openAccount({ name: 'Conta', type: 'checking' });
    const other = L.openAccount({ name: 'Outra', type: 'checking' });
    const cat = L.createCategory({ name: 'Outros', kind: 'expense' });
    const a = L.execute({ type: 'expense', accountId: acc.id, date: date('2026-11-02'), description: 'importado', paymentMethod: 'other', splits: [{ categoryId: cat.id, amount: R('9') }], externalRef: { accountId: acc.id, externalId: 'F1' } }, { idempotencyKey: 'i1' });
    const b = L.execute({ type: 'expense', accountId: acc.id, date: date('2026-11-03'), description: 'manual', paymentMethod: 'pix', splits: [{ categoryId: cat.id, amount: R('7') }] }, { idempotencyKey: 'i2' });
    L.reconcile(b.entries[0].id, { accountId: acc.id, externalId: 'F2' });
    run(db, ledgerToSql(L));
    assert.equal(run(db, `SELECT string_agg(kind, ',' ORDER BY external_id) FROM statement_link WHERE household_id = '${L.householdId}'`), 'imported,reconciled');
    const h = L.householdId;
    assert.match(tryRun(db, `INSERT INTO statement_link (household_id, account_id, external_id, entry_id, kind) VALUES ('${h}', '${acc.id}', 'F1', '${b.entries[0].id}', 'reconciled')`) ?? '', /statement_link_pkey/);
    assert.match(tryRun(db, `INSERT INTO statement_link (household_id, account_id, external_id, entry_id, kind) VALUES ('${h}', '${acc.id}', 'F9', '${a.entries[0].id}', 'reconciled')`) ?? '', /statement_link_entry_id_account_id_key/);
    assert.match(tryRun(db, `BEGIN; INSERT INTO statement_link (household_id, account_id, external_id, entry_id, kind) VALUES ('${h}', '${other.id}', 'G1', '${a.entries[0].id}', 'reconciled'); COMMIT;`) ?? '', /EXTERNAL_ACCOUNT/);
  });

  test('cartões: banco aceita o que o motor produz, dívida em SQL = motor, parcelas protegidas', () => {
    const L = new FinancialLedger();
    const acc = L.openAccount({ name: 'Conta', type: 'checking' });
    L.execute({ type: 'opening_balance', accountId: acc.id, amount: R('5000'), date: date('2026-01-01') }, { idempotencyKey: 'o' });
    const cat = L.createCategory({ name: 'C', kind: 'expense' });
    const card = L.createCard({ name: 'Roxinho', limit: R('3000'), closingDay: 3, dueDay: 10, paymentAccountId: acc.id });
    const six = L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-10'), description: 'Fone', installments: 6, splits: [{ categoryId: cat.id, amount: R('600') }] }, { idempotencyKey: 'p1' });
    const one = L.execute({ type: 'card_purchase', cardId: card.id, date: date('2026-11-12'), description: 'Mercado', installments: 1, splits: [{ categoryId: cat.id, amount: R('100') }] }, { idempotencyKey: 'p2' });
    L.execute({ type: 'card_payment', cardId: card.id, invoiceMonth: competence('2026-12'), fromAccountId: acc.id, amount: R('200'), date: date('2026-12-10') }, { idempotencyKey: 'y1' });
    L.execute({ type: 'reversal', entryId: six.entries[0].id, date: date('2027-01-20'), reason: 'cancelada' }, { idempotencyKey: 'r1' });
    run(db, ledgerToSql(L));
    const h = L.householdId;
    const debt = run(db, `SELECT -sum(l.amount) FROM journal_line l JOIN credit_card c ON c.ledger_account_id = l.ledger_account_id WHERE c.id = '${card.id}'`);
    assert.equal(debt, L.cardLimit(card.id).used.toDecimalString());
    const owedSql = run(db, `SELECT (SELECT COALESCE(sum(amount),0) FROM installment i JOIN installment_plan p ON p.id = i.plan_id WHERE p.card_id = '${card.id}' AND NOT i.removed)
      + (SELECT COALESCE(sum(amount),0) FROM card_invoice_credit WHERE card_id = '${card.id}')
      - (SELECT COALESCE(sum(amount),0) FROM card_payment WHERE card_id = '${card.id}')`);
    assert.equal(owedSql, debt, 'parcelas + créditos − pagamentos = dívida do cartão');
    assert.match(tryRun(db, `UPDATE installment SET removed = false WHERE plan_id = '${six.entries[0].id}' AND number = 6`) ?? '', /IMMUTABLE/);
    assert.match(tryRun(db, `UPDATE installment SET amount = 1 WHERE plan_id = '${one.entries[0].id}'`) ?? '', /IMMUTABLE/);
    assert.match(tryRun(db, `DELETE FROM card_payment WHERE card_id = '${card.id}'`) ?? '', /IMMUTABLE/);
    // Plano cujas parcelas não fecham com o total é recusado
    const e = uuidv7(), ev = L.listEvents()[0].id;
    const lg = Object.fromEntries(L.listLedgers().map((l) => [l.system ?? l.cardId ?? l.financialAccountId, l.id]));
    assert.match(tryRun(db, `BEGIN;
      INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description) VALUES ('${e}', '${h}', '${ev}', '2026-11-20', '2026-11-01', '2026-11-20', 'x');
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, category_id, amount) VALUES ('${h}', '${e}', '${lg.expense}', '${cat.id}', 90);
      INSERT INTO journal_line (household_id, entry_id, ledger_account_id, amount) VALUES ('${h}', '${e}', '${lg[card.id]}', -90);
      INSERT INTO installment_plan (id, household_id, card_id, description, purchase_date, total, installments, visible_from) VALUES ('${e}', '${h}', '${card.id}', 'x', '2026-11-20', 90, 3, '2026-11-20');
      INSERT INTO installment VALUES ('${e}', 1, 30, '2026-12-01', false, NULL), ('${e}', 2, 30, '2027-01-01', false, NULL), ('${e}', 3, 29.99, '2027-02-01', false, NULL);
      COMMIT;`) ?? '', /INSTALLMENTS/);
  });

  test('metas: banco aceita o que o motor produz e recusa separar mais do que o saldo', () => {
    const L = new FinancialLedger();
    const po = L.openAccount({ name: 'Poupança', type: 'savings' });
    L.execute({ type: 'opening_balance', accountId: po.id, amount: R('1000'), date: date('2026-10-01') }, { idempotencyKey: 'g0' });
    const g = L.createGoal({ name: 'Viagem', icon: 'viagem', target: R('5000'), accountId: po.id, createdOn: date('2026-12-01') });
    L.moveGoal(g.id, R('800'), date('2026-12-01'));
    L.moveGoal(g.id, R('-100'), date('2026-12-02'));
    run(db, ledgerToSql(L));
    const h = L.householdId;
    assert.equal(run(db, `SELECT sum(amount) FROM goal_movement WHERE goal_id = '${g.id}'`), '700.00');
    assert.match(tryRun(db, `BEGIN; INSERT INTO goal_movement (id, household_id, goal_id, amount, moved_on) VALUES ('${uuidv7()}', '${h}', '${g.id}', 300.01, '2026-12-03'); COMMIT;`) ?? '', /GOAL_NO_FUNDS/);
    assert.match(tryRun(db, `BEGIN; INSERT INTO goal_movement (id, household_id, goal_id, amount, moved_on) VALUES ('${uuidv7()}', '${h}', '${g.id}', -700.01, '2026-12-03'); COMMIT;`) ?? '', /GOAL_WITHDRAW/);
  });

  test('RLS isola households para o usuário da aplicação', () => {
    const { h } = seed();
    const other = seed().h;
    run(db, `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN CREATE ROLE app_rw LOGIN; END IF; END $$;
      GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO app_rw;`);
    const visible = run(db, `BEGIN; SET LOCAL app.household_id = '${h}'; SELECT count(DISTINCT household_id) || ':' || bool_and(household_id = '${h}') FROM journal_entry; COMMIT;`, 'app_rw');
    assert.equal(visible.split('\n').pop(), '1:true');
    assert.equal(run(db, `SELECT count(*) FROM journal_entry`, 'app_rw'), '0', 'sem household definido, nada aparece');
    const err = tryRun(db, `BEGIN; SET LOCAL app.household_id = '${h}'; INSERT INTO category (id, household_id, kind, name) VALUES ('${randomUUID()}', '${other}', 'expense', 'invasão'); COMMIT;`, 'app_rw');
    assert.match(err ?? '', /row-level security/);
  });

  test('investimentos: banco aceita aportes, resgate com IR e plano mensal da meta; saldo SQL = motor', () => {
    const L = new FinancialLedger();
    const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
    L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('20000'), date: date('2026-01-02') }, { idempotencyKey: 'o' });
    const pts: CdiPoint[] = [];
    for (let d = date('2026-01-02'); d <= '2026-12-03'; d = nextBusinessDayAfter(d)) if (isBusinessDay(d)) pts.push({ date: d, aa: '13.65' });
    const book = new InvestmentBook(L, CdiSeries.fromPoints(pts));
    const g = L.createGoal({ name: 'Casa', target: R('200000'), accountId: nu.id, createdOn: date('2026-05-01'), monthlyPlan: R('1000') });
    L.moveGoal(g.id, R('2000'), date('2026-05-02'));
    const inv = book.create({ name: 'CDB da casa', institution: 'Nubank', pct: '110', liquidity: 'daily', goalId: g.id, date: date('2026-06-01'), amount: R('5000'), fromAccountId: nu.id });
    book.contribute(inv.id, { amount: R('1000'), date: date('2026-11-20'), fromAccountId: nu.id });
    const old = book.create({ name: 'CDB antigo', pct: '100', liquidity: 'maturity', maturity: date('2027-01-04'), date: date('2026-02-02'), amount: R('3000'), fromAccountId: null });
    const r = book.redeem(inv.id, { date: date('2026-12-04'), gross: R('2000'), toAccountId: nu.id, keepInGoal: true });
    assert.ok(r.ir.isPositive());
    run(db, ledgerToSql(L, 'Invest', book));
    for (const a of [nu.id, inv.accountId, old.accountId]) {
      assert.equal(run(db, `SELECT balance FROM v_account_balance WHERE account_id = '${a}'`), L.balance(a).toDecimalString());
    }
    assert.equal(run(db, `SELECT monthly_plan FROM financial_goal WHERE id = '${g.id}'`), '1000.00');
    assert.equal(run(db, `SELECT count(*) FROM investment_redemption_part WHERE redemption_id = '${r.id}'`), String(r.parts.length));
    // Banco recusa: conta comum como conta de investimento, resgate com líquido inconsistente, CDB no vencimento sem data.
    assert.match(tryRun(db, `BEGIN; INSERT INTO investment (id, household_id, name, cdi_percent, liquidity, account_id, created_on) VALUES ('${uuidv7()}', '${L.householdId}', 'X', 100, 'daily', '${nu.id}', '2026-01-02'); COMMIT;`) ?? '', /NOT_INVESTMENT/);
    assert.match(tryRun(db, `UPDATE investment_redemption SET net = net + 1 WHERE id = '${r.id}'`) ?? '', /check constraint/);
    assert.match(tryRun(db, `UPDATE investment SET maturity = NULL, liquidity = 'maturity', version = version + 1 WHERE id = '${inv.id}'`) ?? '', /check constraint/);
    // Resgatar mais principal do que o aporte tem é recusado.
    const lot = book.lotsOf(inv.id)[0];
    assert.match(tryRun(db, `BEGIN; UPDATE investment_redemption_part SET principal = principal + 99999 WHERE lot_id = '${lot.id}'; COMMIT;`) ?? '', /LOT_OVERDRAWN/);
  });

  test('CDI: uma taxa por data, nunca fora da faixa; usuários com e-mail único e só hash de senha', () => {
    run(db, `INSERT INTO cdi_rate (reference_date, annual_rate, source) VALUES ('2026-12-03', 13.65, 'BCB SGS 4389') ON CONFLICT DO NOTHING`);
    assert.match(tryRun(db, `INSERT INTO cdi_rate (reference_date, annual_rate, source) VALUES ('2026-12-03', 13.70, 'x')`) ?? '', /duplicate key/);
    assert.match(tryRun(db, `INSERT INTO cdi_rate (reference_date, annual_rate, source) VALUES ('2026-12-04', 0, 'x')`) ?? '', /check constraint/);
    assert.match(tryRun(db, `INSERT INTO cdi_sync_log (source, ok) VALUES ('x', false)`) ?? '', /check constraint/);
    const h = randomUUID();
    run(db, `INSERT INTO household (id, name, currency) VALUES ('${h}', 'A', 'BRL'); INSERT INTO app_user (id, household_id, email, name, password_hash) VALUES ('${randomUUID()}', '${h}', 'Ana@Mail.com', 'Ana', 'scrypt$32768$8$1$c2Fs$aGFzaA')`);
    assert.match(tryRun(db, `INSERT INTO app_user (id, household_id, email, password_hash) VALUES ('${randomUUID()}', '${h}', 'ana@mail.com', 'scrypt$x')`) ?? '', /app_user_email_lower/);
    assert.match(tryRun(db, `INSERT INTO app_user (id, household_id, email, password_hash) VALUES ('${randomUUID()}', '${h}', 'b@mail.com', 'senha123')`) ?? '', /check constraint/);
    assert.match(tryRun(db, `INSERT INTO app_user (id, household_id, email) VALUES ('${randomUUID()}', '${h}', 'sem-arroba')`) ?? '', /app_user_email_format/);
  });

  test('RLS também isola investimentos e sessões', () => {
    const L1 = new FinancialLedger(), L2 = new FinancialLedger();
    const pts: CdiPoint[] = [{ date: date('2026-12-01'), aa: '13.65' }];
    for (const [L, nm] of [[L1, 'A'], [L2, 'B']] as const) {
      const a = L.openAccount({ name: 'Conta', type: 'checking' });
      L.execute({ type: 'opening_balance', accountId: a.id, amount: R('1000'), date: date('2026-12-01') }, { idempotencyKey: 'o' });
      const b = new InvestmentBook(L, CdiSeries.fromPoints(pts));
      b.create({ name: `CDB ${nm}`, pct: '100', liquidity: 'daily', date: date('2026-12-01'), amount: R('100'), fromAccountId: a.id });
      run(db, ledgerToSql(L, nm, b));
    }
    run(db, `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_rw;`);
    const seen = run(db, `BEGIN; SET LOCAL app.household_id = '${L1.householdId}'; SELECT string_agg(name, ',') FROM investment; COMMIT;`, 'app_rw');
    assert.equal(seen.split('\n').pop(), 'CDB A');
    assert.equal(run(db, `SELECT count(*) FROM investment_lot`, 'app_rw'), '0');
    // Sessões: cada usuário vê só as suas.
    const u1 = randomUUID(), u2 = randomUUID();
    run(db, `INSERT INTO app_user (id, household_id, email) VALUES ('${u1}', '${L1.householdId}', 'u1@x.com'), ('${u2}', '${L2.householdId}', 'u2@x.com');
      INSERT INTO auth_session (token_hash, user_id, expires_at) VALUES (sha256('t1'), '${u1}', now() + interval '1 day'), (sha256('t2'), '${u2}', now() + interval '1 day');`);
    assert.equal(run(db, `BEGIN; SET LOCAL app.user_id = '${u1}'; SELECT count(*) FROM auth_session; COMMIT;`, 'app_rw').split('\n').pop(), '1');
  });
});
