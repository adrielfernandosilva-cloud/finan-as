/**
 * Converte o estado do motor em SQL de inserção.
 * Usado nos testes de integração (o banco precisa aceitar tudo que o motor
 * produz) e como base do backup/restauração e do repositório Postgres.
 */
import type { FinancialLedger, InvestmentBook } from '../../packages/domain/src/index.ts';

const q = (v: unknown): string => {
  if (v === undefined || v === null) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return `'${String(v).replace(/'/g, "''")}'`;
};

export function ledgerToSql(L: FinancialLedger, householdName = 'Teste', book?: InvestmentBook): string {
  const h = L.householdId;
  const out: string[] = ['BEGIN;', `SET LOCAL app.household_id = ${q(h)};`];
  out.push(`INSERT INTO household (id, name, currency) VALUES (${q(h)}, ${q(householdName)}, ${q(L.currency)});`);
  for (const la of L.listLedgers()) {
    out.push(`INSERT INTO ledger_account (id, household_id, kind, name, system) VALUES (${q(la.id)}, ${q(h)}, ${q(la.kind)}, ${q(la.name)}, ${q(la.system)});`);
  }
  for (const a of L.listAccounts()) {
    out.push(`INSERT INTO financial_account (id, household_id, ledger_account_id, name, type, currency, include_in_consolidated, counts_as_available, active) VALUES (${q(a.id)}, ${q(h)}, ${q(a.ledgerAccountId)}, ${q(a.name)}, ${q(a.type)}, ${q(a.currency)}, ${q(a.includeInConsolidated)}, ${q(a.countsAsAvailable)}, ${q(a.active)});`);
  }
  for (const c of L.listCards()) {
    out.push(`INSERT INTO credit_card (id, household_id, ledger_account_id, payment_account_id, name, credit_limit, closing_day, due_day, active) VALUES (${q(c.id)}, ${q(h)}, ${q(c.ledgerAccountId)}, ${q(c.paymentAccountId)}, ${q(c.name)}, ${c.limit.toDecimalString()}, ${c.closingDay}, ${c.dueDay}, ${q(c.active)});`);
  }
  // Pais antes das filhas
  const cats = [...L.listCategories()].sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId));
  for (const c of cats) {
    out.push(`INSERT INTO category (id, household_id, parent_id, kind, name, color, archived) VALUES (${q(c.id)}, ${q(h)}, ${q(c.parentId)}, ${q(c.kind)}, ${q(c.name)}, ${q(c.color)}, ${q(c.archived)});`);
  }
  const entries = L.listEntries();
  for (const ev of L.listEvents()) {
    out.push(`INSERT INTO financial_event (id, household_id, type, description, idempotency_key, request_hash) VALUES (${q(ev.id)}, ${q(h)}, ${q(ev.type)}, ${q(ev.description)}, ${q(ev.idempotencyKey)}, 'x');`);
  }
  for (const e of entries) {
    out.push(`INSERT INTO journal_entry (id, household_id, event_id, operation_date, competence, settlement_date, description, reverses_entry_id) VALUES (${q(e.id)}, ${q(h)}, ${q(e.eventId)}, ${q(e.operationDate)}, ${q(e.competence + '-01')}, ${q(e.settlementDate)}, ${q(e.description)}, ${q(e.reversesEntryId)});`);
    for (const l of e.lines) {
      out.push(`INSERT INTO journal_line (household_id, entry_id, ledger_account_id, category_id, amount, currency) VALUES (${q(h)}, ${q(e.id)}, ${q(l.ledgerAccountId)}, ${q(l.categoryId)}, ${l.amount.toDecimalString()}, ${q(l.amount.currency)});`);
    }
  }
  for (const p of L.listPlans()) {
    out.push(`INSERT INTO installment_plan (id, household_id, card_id, description, purchase_date, total, installments, visible_from) VALUES (${q(p.id)}, ${q(h)}, ${q(p.cardId)}, ${q(p.description)}, ${q(p.purchaseDate)}, ${p.total.toDecimalString()}, ${p.count}, ${q(p.visibleFrom)});`);
    for (const i of p.items) {
      out.push(`INSERT INTO installment (plan_id, number, amount, invoice_month, removed, removed_on) VALUES (${q(p.id)}, ${i.number}, ${i.amount.toDecimalString()}, ${q(i.invoiceMonth + '-01')}, ${q(i.removed)}, ${q(i.removedOn)});`);
    }
  }
  for (const c of L.listInvoiceCredits()) {
    out.push(`INSERT INTO card_invoice_credit (entry_id, household_id, card_id, invoice_month, amount, description, credited_on) VALUES (${q(c.entryId)}, ${q(h)}, ${q(c.cardId)}, ${q(c.invoiceMonth + '-01')}, ${c.amount.toDecimalString()}, ${q(c.description)}, ${q(c.date)});`);
  }
  for (const p of L.listCardPayments()) {
    out.push(`INSERT INTO card_payment (entry_id, household_id, card_id, account_id, invoice_month, amount, paid_on) VALUES (${q(p.entryId)}, ${q(h)}, ${q(p.cardId)}, ${q(p.accountId)}, ${q(p.invoiceMonth + '-01')}, ${p.amount.toDecimalString()}, ${q(p.date)});`);
  }
  for (const g of L.listGoals(true)) {
    out.push(`INSERT INTO financial_goal (id, household_id, account_id, name, icon, target, deadline, created_on, archived, monthly_plan) VALUES (${q(g.id)}, ${q(h)}, ${q(g.accountId)}, ${q(g.name)}, ${q(g.icon)}, ${g.target.toDecimalString()}, ${q(g.deadline)}, ${q(g.createdOn)}, ${q(g.archived)}, ${g.monthlyPlan ? g.monthlyPlan.toDecimalString() : 'NULL'});`);
  }
  for (const m of L.listGoalMovements()) {
    out.push(`INSERT INTO goal_movement (id, household_id, goal_id, amount, moved_on, note) VALUES (${q(m.id)}, ${q(h)}, ${q(m.goalId)}, ${m.amount.toDecimalString()}, ${q(m.date)}, ${q(m.note)});`);
  }
  for (const s of L.listStatementLinks()) {
    out.push(`INSERT INTO statement_link (household_id, account_id, external_id, entry_id, kind) VALUES (${q(h)}, ${q(s.accountId)}, ${q(s.externalId)}, ${q(s.entryId)}, ${q(s.kind)});`);
  }
  for (const inv of book?.list(true) ?? []) {
    out.push(`INSERT INTO investment (id, household_id, name, institution, cdi_percent, liquidity, maturity, account_id, goal_id, created_on, archived) VALUES (${q(inv.id)}, ${q(h)}, ${q(inv.name)}, ${q(inv.institution)}, ${inv.pct}, ${q(inv.liquidity)}, ${q(inv.maturity)}, ${q(inv.accountId)}, ${q(inv.goalId)}, ${q(inv.createdOn)}, ${q(inv.archived)});`);
    for (const l of book!.lotsOf(inv.id)) {
      out.push(`INSERT INTO investment_lot (id, household_id, investment_id, applied_on, principal, entry_id, from_account_id, earmark_moved) VALUES (${q(l.id)}, ${q(h)}, ${q(inv.id)}, ${q(l.date)}, ${l.principal.toDecimalString()}, ${q(l.entryId)}, ${q(l.fromAccountId)}, ${l.earmarkMoved ? l.earmarkMoved.toDecimalString() : 'NULL'});`);
    }
    for (const r of book!.redemptionsOf(inv.id)) {
      out.push(`INSERT INTO investment_redemption (id, household_id, investment_id, redeemed_on, gross, principal, iof, ir, net, entry_id, to_account_id, kept_in_goal) VALUES (${q(r.id)}, ${q(h)}, ${q(inv.id)}, ${q(r.date)}, ${r.gross.toDecimalString()}, ${r.principal.toDecimalString()}, ${r.iof.toDecimalString()}, ${r.ir.toDecimalString()}, ${r.net.toDecimalString()}, ${q(r.entryId)}, ${q(r.toAccountId)}, ${r.keptInGoal ? r.keptInGoal.toDecimalString() : 'NULL'});`);
      for (const p of r.parts) {
        out.push(`INSERT INTO investment_redemption_part (redemption_id, lot_id, household_id, principal, gross, iof, ir) VALUES (${q(r.id)}, ${q(p.lotId)}, ${q(h)}, ${p.principal.toDecimalString()}, ${p.gross.toDecimalString()}, ${p.iof.toDecimalString()}, ${p.ir.toDecimalString()});`);
      }
    }
  }
  out.push('COMMIT;');
  return out.join('\n');
}
