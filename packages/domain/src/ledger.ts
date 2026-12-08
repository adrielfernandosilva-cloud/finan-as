/**
 * Serviço do razão: única porta de gravação. Valida comandos, aplica
 * idempotência, grava eventos e lançamentos imutáveis e registra auditoria.
 *
 * O armazenamento em memória espelha as restrições do schema Postgres
 * (db/migrations/001_core.sql); o repositório Postgres implementará a mesma
 * interface na próxima etapa.
 */
import { Money } from './money.ts';
import { addMonths, competenceOf, type Competence, type LocalDate } from './dates.ts';
import { uuidv7 } from './ids.ts';
import { decode, encode } from './snapshot.ts';
import {
  DomainError,
  assertBalanced,
  entryAmount,
  postCardPayment,
  postCardPurchase,
  postExpense,
  postIncome,
  postInvestmentOpening,
  postInvestmentRedemption,
  postOpeningBalance,
  postReversal,
  postTransfer,
  type EntryDraft,
  type PostingContext,
} from './engine.ts';
import type { Command, CategorySplit, CorrectionCmd, ReversalCmd } from './commands.ts';
import {
  closingDate,
  dueDate,
  invoiceMonthFor,
  paymentDate,
  shiftMonth,
  type Invoice,
  type InvoiceLine,
} from './cards.ts';
import type {
  AuditRecord,
  CardInvoiceCredit,
  CardPayment,
  Category,
  CreditCard,
  InstallmentPlan,
  FinancialAccount,
  FinancialAccountType,
  ExternalRef,
  FinancialGoal,
  GoalMovement,
  FinancialEvent,
  JournalEntry,
  LedgerAccount,
  SystemLedger,
  UUID,
} from './types.ts';

export interface ExecuteOptions {
  idempotencyKey: string;
  actor?: string;
  now?: Date;
  /** Módulo dono do lançamento alvo (ver `manage`). */
  managedBy?: string;
}

export interface ExecuteResult {
  event: FinancialEvent;
  entries: JournalEntry[];
  /** true quando a chave já tinha sido usada e o resultado original foi devolvido. */
  replayed: boolean;
}

export interface OpenAccountInput {
  name: string;
  type: FinancialAccountType;
  institution?: string;
  currency?: string;
  includeInConsolidated?: boolean;
  countsAsAvailable?: boolean;
}

const AVAILABLE_BY_DEFAULT: Record<FinancialAccountType, boolean> = {
  checking: true,
  cash: true,
  digital_wallet: true,
  savings: false,
  investment: false,
  other: false,
};

/**
 * Serialização canônica do comando, para comparar payloads de idempotência.
 * Comparar o texto canônico inteiro é exato (sem risco de colisão de hash);
 * no banco, guarda-se o SHA-256 deste texto.
 */
function stableHash(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v instanceof Money) return { $money: v.toDecimalString(), c: v.currency };
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

const refKey = (r: ExternalRef) => `${r.accountId}|${r.externalId}`;
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const monthLabel = (m: Competence) => `${MONTHS[Number(m.slice(5, 7)) - 1]} de ${m.slice(0, 4)}`;

export class FinancialLedger {
  readonly householdId: UUID;
  private readonly ledgers = new Map<UUID, LedgerAccount>();
  private readonly systemLedgers = new Map<SystemLedger, UUID>();
  private readonly accounts = new Map<UUID, FinancialAccount>();
  private readonly categories = new Map<UUID, Category>();
  private readonly entries = new Map<UUID, JournalEntry>();
  private readonly events = new Map<UUID, FinancialEvent>();
  private readonly idempotency = new Map<string, { hash: string; eventId: UUID }>();
  private readonly openingDates = new Map<UUID, LocalDate>();
  /** conta|id externo → lançamento (importado ou conciliado). Impede importar a mesma transação duas vezes. */
  private readonly externalIndex = new Map<string, UUID>();
  /** lançamento|conta já conciliados com uma linha de extrato. */
  private readonly reconciled = new Set<string>();
  readonly audit: AuditRecord[] = [];
  private readonly cards = new Map<UUID, CreditCard>();
  private readonly plans = new Map<UUID, InstallmentPlan>();
  private readonly credits: CardInvoiceCredit[] = [];
  private readonly payments: CardPayment[] = [];
  /** Feriados considerados no ajuste de vencimento (AAAA-MM-DD). */
  readonly holidays = new Set<string>();
  private readonly goals = new Map<UUID, FinancialGoal>();
  private readonly goalMoves: GoalMovement[] = [];
  /** Lançamentos controlados por outro módulo (ex.: investimentos): só ele pode excluir/estornar/corrigir. */
  private readonly managed = new Map<UUID, string>();

  constructor(readonly currency = 'BRL', householdId: UUID = uuidv7()) {
    this.householdId = householdId;
    this.createSystemLedger('opening_equity', 'equity', 'Saldo de abertura');
    this.createSystemLedger('income', 'income', 'Receitas');
    this.createSystemLedger('expense', 'expense', 'Despesas');
    this.createSystemLedger('unrealized_gain', 'equity', 'Ganho não realizado');
  }

  private createSystemLedger(system: SystemLedger, kind: LedgerAccount['kind'], name: string): void {
    const id = uuidv7();
    this.ledgers.set(id, { id, householdId: this.householdId, kind, name, system });
    this.systemLedgers.set(system, id);
  }

  private log(actor: string, action: string, entity: string, entityId: UUID, after?: unknown, before?: unknown) {
    this.audit.push({
      id: uuidv7(),
      householdId: this.householdId,
      at: new Date().toISOString(),
      actor,
      action,
      entity,
      entityId,
      before,
      after,
    });
  }

  // ---------- Cadastros ----------

  openAccount(input: OpenAccountInput, actor = 'user'): FinancialAccount {
    const currency = input.currency ?? this.currency;
    if (currency !== this.currency) {
      throw new DomainError('CURRENCY', `Somente ${this.currency} é suportado na v1`);
    }
    if (!input.name.trim()) throw new DomainError('NAME_REQUIRED', 'Nome da conta é obrigatório');
    const ledgerId = uuidv7();
    const accountId = uuidv7();
    this.ledgers.set(ledgerId, {
      id: ledgerId,
      householdId: this.householdId,
      kind: 'asset',
      name: input.name,
      financialAccountId: accountId,
    });
    const account: FinancialAccount = {
      id: accountId,
      householdId: this.householdId,
      name: input.name.trim(),
      type: input.type,
      institution: input.institution,
      currency,
      includeInConsolidated: input.includeInConsolidated ?? true,
      countsAsAvailable: input.countsAsAvailable ?? AVAILABLE_BY_DEFAULT[input.type],
      active: true,
      ledgerAccountId: ledgerId,
    };
    this.accounts.set(accountId, account);
    this.log(actor, 'create', 'financial_account', accountId, account);
    return account;
  }

  /** Conta com saldo diferente de zero não pode ser desativada. */
  deactivateAccount(accountId: UUID, actor = 'user'): void {
    const acc = this.requireAccount(accountId);
    if (!this.balance(accountId).isZero()) {
      throw new DomainError('ACCOUNT_HAS_BALANCE', 'Zere o saldo (transferência) antes de desativar a conta');
    }
    const before = { ...acc };
    acc.active = false;
    this.log(actor, 'deactivate', 'financial_account', accountId, { ...acc }, before);
  }

  createCategory(input: { name: string; kind: 'income' | 'expense'; parentId?: UUID; color?: string }, actor = 'user'): Category {
    const name = this.validCategoryName(input.name);
    if (input.parentId) {
      const parent = this.requireCategory(input.parentId);
      if (parent.kind !== input.kind) throw new DomainError('CATEGORY_KIND', 'Subcategoria deve ter o mesmo tipo da categoria');
      if (parent.parentId) throw new DomainError('CATEGORY_DEPTH', 'São permitidos apenas dois níveis');
      if (parent.archived) throw new DomainError('CATEGORY_ARCHIVED', `Categoria "${parent.name}" está arquivada`);
    }
    this.assertUniqueName(name, input.kind, input.parentId);
    const cat: Category = {
      id: uuidv7(),
      householdId: this.householdId,
      name,
      kind: input.kind,
      parentId: input.parentId,
      color: this.validColor(input.color),
      archived: false,
    };
    this.categories.set(cat.id, cat);
    this.log(actor, 'create', 'category', cat.id, cat);
    return cat;
  }

  /**
   * Renomear, mudar cor ou mover não altera lançamentos: eles apontam para o id.
   * Mudar o tipo (despesa/receita) só vale para categoria sem uso e sem subcategorias,
   * para não transformar despesas já lançadas em receitas.
   */
  updateCategory(
    id: UUID,
    patch: { name?: string; parentId?: UUID | null; color?: string | null; kind?: 'income' | 'expense' },
    actor = 'user',
  ): Category {
    const cat = this.requireCategory(id);
    const next = { ...cat };
    if (patch.name !== undefined) next.name = this.validCategoryName(patch.name);
    if (patch.kind !== undefined && patch.kind !== cat.kind) {
      if (this.categoryUseCount(id) > 0) throw new DomainError('CATEGORY_IN_USE', 'Categoria já usada em lançamentos não pode mudar de tipo');
      if (this.childrenOf(id).length) throw new DomainError('CATEGORY_KIND', 'Categoria com subcategorias não pode mudar de tipo');
      next.kind = patch.kind;
    }
    if (patch.parentId !== undefined) {
      if (patch.parentId === null) next.parentId = undefined;
      else {
        const parent = this.requireCategory(patch.parentId);
        if (parent.id === id || parent.parentId) throw new DomainError('CATEGORY_DEPTH', 'Hierarquia inválida');
        if (this.childrenOf(id).length) throw new DomainError('CATEGORY_DEPTH', 'Categoria com subcategorias não pode virar subcategoria');
        if (parent.archived) throw new DomainError('CATEGORY_ARCHIVED', `Categoria "${parent.name}" está arquivada`);
        next.parentId = parent.id;
      }
    }
    if (next.parentId && this.requireCategory(next.parentId).kind !== next.kind) throw new DomainError('CATEGORY_KIND', 'Tipos diferentes');
    if (patch.color !== undefined) next.color = patch.color === null ? undefined : this.validColor(patch.color);
    if (!cat.archived) this.assertUniqueName(next.name, next.kind, next.parentId, id);
    const before = { ...cat };
    Object.assign(cat, next);
    if (next.parentId === undefined) delete cat.parentId;
    if (next.color === undefined) delete cat.color;
    this.log(actor, 'update', 'category', id, { ...cat }, before);
    return cat;
  }

  /**
   * Exclusão física só se nunca usada e sem subcategorias; caso contrário, arquiva
   * (some das listas de escolha, mas o histórico continua contando nela).
   * Arquivar uma principal arquiva as subcategorias junto.
   */
  deleteCategory(id: UUID, actor = 'user'): 'deleted' | 'archived' {
    const cat = this.requireCategory(id);
    const kids = this.childrenOf(id);
    if (this.categoryUseCount(id) > 0 || kids.length) {
      for (const c of [cat, ...kids]) {
        if (c.archived) continue;
        const before = { ...c };
        c.archived = true;
        this.log(actor, 'archive', 'category', c.id, { ...c }, before);
      }
      return 'archived';
    }
    this.categories.delete(id);
    this.log(actor, 'delete', 'category', id, undefined, cat);
    return 'deleted';
  }

  /** Reativa uma categoria arquivada (a principal precisa estar ativa). */
  restoreCategory(id: UUID, actor = 'user'): Category {
    const cat = this.requireCategory(id);
    if (!cat.archived) return cat;
    if (cat.parentId && this.requireCategory(cat.parentId).archived) {
      throw new DomainError('CATEGORY_ARCHIVED', 'Reative a categoria principal primeiro');
    }
    this.assertUniqueName(cat.name, cat.kind, cat.parentId, id);
    const before = { ...cat };
    cat.archived = false;
    this.log(actor, 'restore', 'category', id, { ...cat }, before);
    return cat;
  }

  /** Quantos lançamentos usam a categoria (contando cada registro uma vez). */
  categoryUseCount(id: UUID): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.lines.some((l) => l.categoryId === id)) n++;
    return n;
  }

  private validCategoryName(name: string): string {
    const n = (name ?? '').trim().replace(/\s+/g, ' ');
    if (!n) throw new DomainError('CATEGORY_NAME', 'Dê um nome à categoria');
    if (n.length > 60) throw new DomainError('CATEGORY_NAME', 'Nome muito longo (máximo 60 caracteres)');
    return n;
  }

  private validColor(color?: string): string | undefined {
    if (color === undefined || color === '') return undefined;
    const c = color.toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(c)) throw new DomainError('CATEGORY_COLOR', 'Cor inválida');
    return c;
  }

  private assertUniqueName(name: string, kind: 'income' | 'expense', parentId: UUID | undefined, exceptId?: UUID): void {
    const key = name.toLocaleLowerCase('pt-BR');
    const clash = [...this.categories.values()].find(
      (c) => c.id !== exceptId && !c.archived && c.kind === kind && (c.parentId ?? null) === (parentId ?? null) && c.name.toLocaleLowerCase('pt-BR') === key,
    );
    if (clash) throw new DomainError('CATEGORY_DUPLICATE', `Já existe a categoria "${clash.name}" aqui`);
  }

  // ---------- Metas ----------
  // A meta não movimenta dinheiro: marca quanto do saldo de uma conta já tem destino.
  // Regra: o total separado em metas de uma conta nunca passa do saldo dela.

  createGoal(input: { name: string; icon?: string; target: Money; deadline?: LocalDate; accountId: UUID; createdOn: LocalDate; monthlyPlan?: Money }, actor = 'user'): FinancialGoal {
    const name = input.name.trim();
    if (!name) throw new DomainError('NAME_REQUIRED', 'Dê um nome para a meta');
    if (!input.target.isPositive()) throw new DomainError('GOAL_TARGET', 'O valor da meta precisa ser maior que zero');
    if (input.deadline && input.deadline <= input.createdOn) throw new DomainError('GOAL_DEADLINE', 'O prazo precisa ser uma data futura');
    this.requireActiveAccount(input.accountId);
    if (input.monthlyPlan && input.monthlyPlan.isNegative()) throw new DomainError('GOAL_PLAN', 'O valor mensal não pode ser negativo');
    const g: FinancialGoal = { id: uuidv7(), householdId: this.householdId, name, icon: input.icon ?? 'outro', target: input.target, deadline: input.deadline, accountId: input.accountId, createdOn: input.createdOn, archived: false };
    if (input.monthlyPlan?.isPositive()) g.monthlyPlan = input.monthlyPlan;
    this.goals.set(g.id, g);
    this.log(actor, 'create', 'goal', g.id, { ...g, target: g.target.toDecimalString() });
    return { ...g };
  }

  updateGoal(id: UUID, patch: Partial<Pick<FinancialGoal, 'name' | 'icon' | 'target' | 'deadline' | 'monthlyPlan'>>, actor = 'user'): FinancialGoal {
    const g = this.requireGoal(id);
    const next = { ...g, ...patch };
    if (next.monthlyPlan && next.monthlyPlan.isNegative()) throw new DomainError('GOAL_PLAN', 'O valor mensal não pode ser negativo');
    if ('monthlyPlan' in patch && !patch.monthlyPlan?.isPositive()) delete next.monthlyPlan;
    if (!next.name.trim()) throw new DomainError('NAME_REQUIRED', 'Dê um nome para a meta');
    if (!next.target.isPositive()) throw new DomainError('GOAL_TARGET', 'O valor da meta precisa ser maior que zero');
    const before = { ...g, target: g.target.toDecimalString() };
    Object.assign(g, next);
    if (!next.monthlyPlan) delete g.monthlyPlan;
    this.log(actor, 'update', 'goal', id, { ...g, target: g.target.toDecimalString() }, before);
    return { ...g };
  }

  /** Arquiva a meta e devolve o dinheiro separado para o saldo livre da conta. */
  archiveGoal(id: UUID, date: LocalDate, actor = 'user'): void {
    const g = this.requireGoal(id);
    const acc = this.goalSaved(id);
    if (acc.isPositive()) this.goalMoves.push({ id: uuidv7(), goalId: id, amount: acc.neg(), date, note: 'meta encerrada' });
    g.archived = true;
    this.log(actor, 'archive', 'goal', id);
  }

  /** Guardar (valor positivo) ou retirar (negativo) dinheiro de uma meta. */
  moveGoal(id: UUID, amount: Money, date: LocalDate, note?: string, actor = 'user'): GoalMovement {
    const g = this.requireGoal(id);
    if (g.archived) throw new DomainError('GOAL_ARCHIVED', 'Meta encerrada');
    if (amount.isZero()) throw new DomainError('ZERO_AMOUNT', 'Informe um valor');
    if (amount.isNegative() && amount.abs().compare(this.goalSaved(id)) > 0) {
      throw new DomainError('GOAL_WITHDRAW', `A meta tem ${this.goalSaved(id).format()} guardados`);
    }
    if (amount.isPositive()) {
      const free = this.balance(g.accountId).sub(this.allocatedIn(g.accountId));
      if (amount.compare(free) > 0) {
        throw new DomainError('GOAL_NO_FUNDS', `Na conta ${this.getAccount(g.accountId).name} há ${free.isPositive() ? free.format() : 'R$ 0,00'} livres para separar`);
      }
    }
    const m: GoalMovement = { id: uuidv7(), goalId: id, amount, date, note };
    this.goalMoves.push(m);
    this.log(actor, amount.isPositive() ? 'goal_deposit' : 'goal_withdraw', 'goal', id, { amount: amount.toDecimalString(), date });
    return { ...m };
  }

  private requireGoal(id: UUID): FinancialGoal {
    const g = this.goals.get(id);
    if (!g) throw new DomainError('GOAL_NOT_FOUND', 'Meta não encontrada');
    return g;
  }

  listGoals(includeArchived = false): FinancialGoal[] {
    return [...this.goals.values()].filter((g) => includeArchived || !g.archived).map((g) => ({ ...g }));
  }

  listGoalMovements(goalId?: UUID): GoalMovement[] {
    return this.goalMoves.filter((m) => !goalId || m.goalId === goalId).map((m) => ({ ...m }));
  }

  goalSaved(id: UUID, upTo?: LocalDate): Money {
    return Money.sum(this.goalMoves.filter((m) => m.goalId === id && (!upTo || m.date <= upTo)).map((m) => m.amount), this.currency);
  }

  /** Quanto do saldo de uma conta está separado em metas ativas. */
  allocatedIn(accountId: UUID, upTo?: LocalDate): Money {
    return Money.sum([...this.goals.values()].filter((g) => g.accountId === accountId).map((g) => this.goalSaved(g.id, upTo)), this.currency);
  }

  /**
   * Situação da meta: quanto falta, percentual, quanto guardar por mês até o prazo
   * e, sem prazo, em quanto tempo chega no ritmo dos aportes dos últimos 3 meses.
   */
  goalStatus(id: UUID, today: LocalDate) {
    const g = this.requireGoal(id);
    const saved = this.goalSaved(id);
    const missing = g.target.sub(saved);
    const pct = Math.min(100, Math.max(0, Number((saved.cents * 10000n) / g.target.cents) / 100));
    const monthsBetween = (a: LocalDate, b: LocalDate) => {
      const [ya, ma, da] = a.split('-').map(Number), [yb, mb, db] = b.split('-').map(Number);
      return Math.max(0, (yb - ya) * 12 + (mb - ma) - (db < da ? 1 : 0));
    };
    const daysLeft = g.deadline ? Math.max(0, Math.round((Date.parse(g.deadline) - Date.parse(today)) / 864e5)) : null;
    // Meses até o prazo, contando um mês incompleto como um mês inteiro de aporte.
    const whole = g.deadline ? monthsBetween(today, g.deadline) : 0;
    const monthsLeft = g.deadline ? Math.max(1, whole + (addMonths(today, whole) < g.deadline ? 1 : 0)) : null;
    const monthly = missing.isPositive() && monthsLeft ? Money.fromCents((missing.cents + BigInt(monthsLeft) - 1n) / BigInt(monthsLeft)) : Money.zero(this.currency);
    const from = shiftMonth(competenceOf(today), -3);
    const recent = Money.sum(this.goalMoves.filter((m) => m.goalId === id && m.amount.isPositive() && m.date >= `${from}-01` && m.date <= today).map((m) => m.amount), this.currency);
    const pace = Money.fromCents(recent.cents / 3n);
    const etaMonths = missing.isPositive() && pace.isPositive() ? Number((missing.cents + pace.cents - 1n) / pace.cents) : null;
    const accountShort = this.balance(g.accountId).compare(this.allocatedIn(g.accountId)) < 0;
    return { goal: { ...g }, saved, missing: missing.isPositive() ? missing : Money.zero(this.currency), pct, done: !missing.isPositive(), daysLeft, monthsLeft, monthly, pace, etaMonths, overdue: !!g.deadline && today > g.deadline && missing.isPositive(), accountShort };
  }

  // ---------- Cartões de crédito ----------

  createCard(input: { name: string; limit: Money; closingDay: number; dueDay: number; paymentAccountId: UUID }, actor = 'user'): CreditCard {
    const name = input.name.trim();
    if (!name) throw new DomainError('NAME_REQUIRED', 'Nome do cartão é obrigatório');
    if (!input.limit.isPositive()) throw new DomainError('LIMIT', 'O limite precisa ser maior que zero');
    for (const [d, label] of [[input.closingDay, 'fechamento'], [input.dueDay, 'vencimento']] as const) {
      if (!Number.isInteger(d) || d < 1 || d > 31) throw new DomainError('CARD_DAY', `Dia de ${label} deve ser de 1 a 31`);
    }
    if (input.closingDay === input.dueDay) throw new DomainError('CARD_DAY', 'Fechamento e vencimento não podem ser no mesmo dia');
    this.requireActiveAccount(input.paymentAccountId);
    const ledgerId = uuidv7();
    const id = uuidv7();
    this.ledgers.set(ledgerId, { id: ledgerId, householdId: this.householdId, kind: 'liability', name: `Cartão ${name}`, cardId: id });
    const card: CreditCard = { id, householdId: this.householdId, name, limit: input.limit, closingDay: input.closingDay, dueDay: input.dueDay, paymentAccountId: input.paymentAccountId, ledgerAccountId: ledgerId, active: true };
    this.cards.set(id, card);
    this.log(actor, 'create', 'credit_card', id, { ...card, limit: card.limit.toDecimalString() });
    return { ...card };
  }

  /** Muda nome, limite, conta de pagamento ou dias. Compras já lançadas mantêm as faturas em que entraram. */
  updateCard(id: UUID, patch: Partial<Pick<CreditCard, 'name' | 'limit' | 'closingDay' | 'dueDay' | 'paymentAccountId'>>, actor = 'user'): CreditCard {
    const card = this.requireActiveCard(id);
    const next = { ...card, ...patch };
    if (!next.name.trim()) throw new DomainError('NAME_REQUIRED', 'Nome do cartão é obrigatório');
    if (!next.limit.isPositive()) throw new DomainError('LIMIT', 'O limite precisa ser maior que zero');
    if (next.closingDay === next.dueDay) throw new DomainError('CARD_DAY', 'Fechamento e vencimento não podem ser no mesmo dia');
    this.requireActiveAccount(next.paymentAccountId);
    const before = { ...card, limit: card.limit.toDecimalString() };
    Object.assign(card, next);
    this.log(actor, 'update', 'credit_card', id, { ...card, limit: card.limit.toDecimalString() }, before);
    return { ...card };
  }

  private requireActiveCard(id: UUID): CreditCard {
    const c = this.cards.get(id);
    if (!c) throw new DomainError('CARD_NOT_FOUND', 'Cartão não encontrado');
    if (!c.active) throw new DomainError('CARD_INACTIVE', `Cartão "${c.name}" está inativo`);
    return c;
  }

  listCards(): CreditCard[] {
    return [...this.cards.values()].map((c) => ({ ...c }));
  }

  /** Planos de parcelas (toda compra no cartão tem um; à vista = 1 parcela). */
  listPlans(cardId?: UUID): InstallmentPlan[] {
    return [...this.plans.values()].filter((p) => !cardId || p.cardId === cardId).map((p) => ({ ...p, items: p.items.map((i) => ({ ...i })) }));
  }

  listCardPayments(cardId?: UUID): CardPayment[] {
    return this.payments.filter((p) => !cardId || p.cardId === cardId).map((p) => ({ ...p }));
  }

  listInvoiceCredits(cardId?: UUID): CardInvoiceCredit[] {
    return this.credits.filter((c) => !cardId || c.cardId === cardId).map((c) => ({ ...c }));
  }

  /** Lançamento é compra no cartão (e por isso não aparece na visão de caixa)? */
  isCardPurchase(entryId: UUID): boolean {
    return this.plans.has(entryId);
  }

  private applyCardEffects(cmd: Command, entries: JournalEntry[]): void {
    if (cmd.type === 'card_purchase') this.createPlan(cmd.cardId, entries[0], cmd.installments);
    if (cmd.type === 'card_payment') {
      this.payments.push({ entryId: entries[0].id, cardId: cmd.cardId, invoiceMonth: cmd.invoiceMonth, amount: cmd.amount, date: cmd.date, accountId: cmd.fromAccountId });
    }
    if (cmd.type === 'reversal') this.reverseCardPurchase(cmd, entries[0]);
    if (cmd.type === 'correction' && this.plans.has(cmd.entryId)) {
      const at = cmd.effectiveDate ?? this.entries.get(cmd.entryId)!.operationDate;
      const billed = this.cancelPlan(this.plans.get(cmd.entryId)!, at, true, entries[0].id);
      const rep = cmd.replacement;
      // Se o valor antigo já foi cobrado, o novo valor entra a partir da fatura aberta, não numa fatura fechada.
      if (rep.type === 'card_purchase') this.createPlan(rep.cardId, entries[1], rep.installments, billed ? invoiceMonthFor(this.cards.get(rep.cardId)!, at) : undefined, at > entries[1].operationDate ? at : entries[1].operationDate);
    }
  }

  private createPlan(cardId: UUID, entry: JournalEntry, count: number, notBefore?: Competence, visibleFrom?: LocalDate): void {
    const card = this.cards.get(cardId)!;
    const total = entryAmount(entry);
    const natural = invoiceMonthFor(card, entry.operationDate);
    const first = notBefore && notBefore > natural ? notBefore : natural;
    const parts = total.allocate(count);
    this.plans.set(entry.id, {
      id: entry.id,
      cardId,
      description: entry.description,
      purchaseDate: entry.operationDate,
      total,
      count,
      categoryIds: entry.lines.filter((l) => l.categoryId).map((l) => l.categoryId!),
      items: parts.map((amount, i) => ({ number: i + 1, amount, invoiceMonth: shiftMonth(first, i), removed: false })),
      visibleFrom: visibleFrom ?? entry.operationDate,
    });
  }

  /**
   * Cancela uma compra nas faturas.
   * Parcelas em faturas ainda abertas saem; parcelas já faturadas voltam como crédito
   * na fatura aberta (é assim que os bancos fazem). Na edição antes de qualquer
   * fechamento, a compra some inteira, sem crédito.
   */
  private cancelPlan(plan: InstallmentPlan, at: LocalDate, isEdit: boolean, entryId: UUID): boolean {
    const card = this.cards.get(plan.cardId)!;
    const live = plan.items.filter((i) => !i.removed);
    const billed = live.filter((i) => closingDate(card, i.invoiceMonth) <= at);
    for (const i of live) if (!billed.includes(i)) { i.removed = true; i.removedOn = at; }
    if (isEdit && billed.length === 0) return false;
    const sum = Money.sum(billed.map((i) => i.amount));
    if (sum.isPositive()) {
      this.credits.push({ entryId, cardId: card.id, invoiceMonth: invoiceMonthFor(card, at), amount: sum.neg(), description: `${isEdit ? 'Crédito por correção' : 'Estorno'}: ${plan.description}`, date: at });
    }
    return billed.length > 0;
  }

  private reverseCardPurchase(cmd: ReversalCmd, reversal: JournalEntry): void {
    const plan = this.plans.get(cmd.entryId);
    if (!plan) return;
    const amount = entryAmount(reversal);
    const priorReversed = this.reversedAmount(plan.id).sub(amount);
    if (priorReversed.isZero() && amount.equals(plan.total)) {
      this.cancelPlan(plan, cmd.date, false, reversal.id);
      return;
    }
    const card = this.cards.get(plan.cardId)!;
    this.credits.push({ entryId: reversal.id, cardId: card.id, invoiceMonth: invoiceMonthFor(card, cmd.date), amount: amount.neg(), description: `Estorno: ${plan.description}`, date: cmd.date });
  }

  /**
   * Faturas do cartão, da primeira com movimento até a última parcela agendada.
   * `today` decide o status e quando um saldo não pago passa para a fatura seguinte.
   * `knownBefore` reconstrói as faturas como eram no início daquele dia: só compras,
   * créditos, pagamentos e exclusões anteriores a ele (para o histórico do limite diário).
   */
  invoices(cardId: UUID, today: LocalDate, knownBefore?: LocalDate): Invoice[] {
    const card = this.cards.get(cardId);
    if (!card) throw new DomainError('CARD_NOT_FOUND', 'Cartão não encontrado');
    const kb = knownBefore;
    const plans = [...this.plans.values()].filter((p) => p.cardId === cardId && (!kb || p.visibleFrom < kb))
      .map((p) => ({ ...p, items: p.items.map((i) => ({ ...i, removed: i.removed && (!kb || (i.removedOn ?? '') < kb) })) }));
    const credits = this.credits.filter((c) => c.cardId === cardId && (!kb || c.date < kb));
    const pays = this.payments.filter((p) => p.cardId === cardId && (!kb || p.date < kb));
    const open = invoiceMonthFor(card, today);
    const months = [open, ...plans.flatMap((p) => p.items.filter((i) => !i.removed).map((i) => i.invoiceMonth)), ...credits.map((c) => c.invoiceMonth), ...pays.map((p) => p.invoiceMonth)].sort();
    const out: Invoice[] = [];
    for (let m = months[0]; m <= months[months.length - 1]; m = shiftMonth(m, 1)) {
      const lines: InvoiceLine[] = [];
      for (const p of plans) {
        for (const i of p.items) {
          if (i.removed || i.invoiceMonth !== m) continue;
          lines.push({ kind: 'installment', description: p.description, amount: i.amount, purchaseDate: p.purchaseDate, planId: p.id, number: i.number, count: p.count });
        }
      }
      for (const c of credits) if (c.invoiceMonth === m) lines.push({ kind: 'credit', description: c.description, amount: c.amount });
      const closing = closingDate(card, m);
      const prev = out[out.length - 1];
      if (prev && closing <= today) {
        const pre = prev.total.sub(prev.paid);
        if (!pre.isZero()) {
          prev.carriedOut = pre;
          prev.outstanding = Money.zero(this.currency);
          lines.unshift({ kind: 'carry', description: `Saldo da fatura de ${monthLabel(prev.month)}`, amount: pre });
        }
      }
      lines.sort((a, b) => (a.purchaseDate ?? '').localeCompare(b.purchaseDate ?? ''));
      const total = Money.sum(lines.map((l) => l.amount), this.currency);
      const mp = pays.filter((p) => p.invoiceMonth === m);
      const paid = Money.sum(mp.map((p) => p.amount.sub(this.reversedAmountBefore(p.entryId, kb))), this.currency);
      out.push({
        cardId, month: m, closingDate: closing, dueDate: dueDate(card, m), paymentDate: paymentDate(card, m, this.holidays),
        lines, total, paid, carriedOut: Money.zero(this.currency), outstanding: total.sub(paid), status: 'open',
        paidAt: mp.length ? mp.map((p) => p.date).sort().at(-1) : undefined,
      });
    }
    for (const inv of out) {
      if (!inv.carriedOut.isZero()) inv.status = 'carried';
      else if (today < inv.closingDate) inv.status = inv.month === open ? 'open' : 'future';
      else if (!inv.outstanding.isPositive()) inv.status = inv.total.isPositive() ? 'paid' : 'empty';
      else if (today > inv.paymentDate) inv.status = 'overdue';
      else inv.status = 'closed';
    }
    return out;
  }

  /** Limite total, usado (dívida atual, incluindo parcelas futuras) e disponível. */
  cardLimit(cardId: UUID): { limit: Money; used: Money; available: Money } {
    const card = this.cards.get(cardId);
    if (!card) throw new DomainError('CARD_NOT_FOUND', 'Cartão não encontrado');
    const used = this.sumLines(() => true, (l) => l.ledgerAccountId === card.ledgerAccountId).neg();
    return { limit: card.limit, used, available: card.limit.sub(used) };
  }

  /**
   * Saídas de dinheiro já previstas: o saldo de cada fatura não paga, na data em que
   * o dinheiro deve sair. Faturas vencidas entram hoje, para não sumirem da projeção.
   */
  plannedCashFlows(today: LocalDate, knownBefore?: LocalDate): { date: LocalDate; accountId: UUID; amount: Money; description: string; cardId: UUID; invoiceMonth: Competence; status: Invoice['status'] }[] {
    const out = [];
    for (const card of this.cards.values()) {
      if (!card.active) continue;
      for (const inv of this.invoices(card.id, today, knownBefore)) {
        if (!inv.outstanding.isPositive() || inv.status === 'carried') continue;
        out.push({
          date: inv.status === 'overdue' ? today : inv.paymentDate,
          accountId: card.paymentAccountId,
          amount: inv.outstanding.neg(),
          description: `Fatura ${card.name} (${monthLabel(inv.month)})`,
          cardId: card.id,
          invoiceMonth: inv.month,
          status: inv.status,
        });
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Visão de caixa do mês, como aparece no extrato bancário: receitas que entraram e
   * despesas que saíram das contas (incluindo pagamentos de fatura como uma saída única).
   * Compras no cartão não entram aqui; transferências entre contas próprias e saldos iniciais também não.
   */
  cashSummary(month: Competence, opts: { onlyAvailable?: boolean } = {}): { income: Money; expense: Money } {
    const own = new Set([...this.accounts.values()].filter((a) => a.includeInConsolidated && (!opts.onlyAvailable || a.countsAsAvailable)).map((a) => a.ledgerAccountId));
    const kinds = new Map([...this.ledgers.values()].map((l) => [l.id, l.kind]));
    let income = 0n, expense = 0n;
    for (const e of this.entries.values()) {
      if (competenceOf(e.settlementDate) !== month) continue;
      const delta = e.lines.filter((l) => own.has(l.ledgerAccountId)).reduce((t, l) => t + l.amount.cents, 0n);
      if (delta === 0n) continue;
      const other = e.lines.filter((l) => !own.has(l.ledgerAccountId)).map((l) => kinds.get(l.ledgerAccountId));
      if (other.includes('income')) income += delta;
      else if (other.includes('expense') || other.includes('liability')) expense -= delta;
    }
    return { income: Money.fromCents(income, this.currency), expense: Money.fromCents(expense, this.currency) };
  }

  // ---------- Execução de comandos ----------

  execute(cmd: Command, opts: ExecuteOptions): ExecuteResult {
    const actor = opts.actor ?? 'user';
    const hash = stableHash(cmd);
    const prior = this.idempotency.get(opts.idempotencyKey);
    if (prior) {
      if (prior.hash !== hash) {
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'Chave de idempotência reutilizada com outro conteúdo');
      }
      const event = this.events.get(prior.eventId)!;
      return { event, entries: event.entryIds.map((id) => this.entries.get(id)!), replayed: true };
    }

    if (cmd.type === 'void' || cmd.type === 'reversal' || cmd.type === 'correction') {
      const owner = this.managed.get(cmd.entryId);
      if (owner && owner !== opts.managedBy) {
        throw new DomainError('MANAGED_ENTRY', owner === 'investment'
          ? 'Este lançamento é de um investimento; altere pela aba Investimentos'
          : 'Este lançamento é controlado por outro módulo');
      }
    }
    const drafts = this.plan(cmd);
    // Toda validação acontece antes de gravar: ou grava tudo, ou nada.
    for (const d of drafts) assertBalanced(d.lines);

    const now = (opts.now ?? new Date()).toISOString();
    const eventId = uuidv7();
    const entries: JournalEntry[] = drafts.map((d) =>
      Object.freeze({
        ...d,
        lines: Object.freeze(d.lines.map((l) => Object.freeze({ ...l }))) as unknown as JournalEntry['lines'],
        id: uuidv7(),
        householdId: this.householdId,
        eventId,
        createdAt: now,
      }),
    );
    const event: FinancialEvent = Object.freeze({
      id: eventId,
      householdId: this.householdId,
      type: cmd.type,
      description: entries[entries.length - 1].description,
      idempotencyKey: opts.idempotencyKey,
      entryIds: entries.map((e) => e.id),
      createdAt: now,
      notes: 'notes' in cmd ? cmd.notes : undefined,
    });

    for (const e of entries) {
      this.entries.set(e.id, e);
      if (e.externalRef) {
        this.externalIndex.set(refKey(e.externalRef), e.id);
        this.reconciled.add(`${e.id}|${e.externalRef.accountId}`);
      }
    }
    this.events.set(eventId, event);
    this.idempotency.set(opts.idempotencyKey, { hash, eventId });
    if (cmd.type === 'opening_balance') this.openingDates.set(cmd.accountId, cmd.date);
    this.applyCardEffects(cmd, entries);
    this.log(actor, cmd.type, 'financial_event', eventId, { entries: event.entryIds });
    return { event, entries, replayed: false };
  }

  private context(): PostingContext {
    return {
      ledgerOf: (id) => this.requireActiveAccount(id).ledgerAccountId,
      cardLedgerOf: (id) => this.requireActiveCard(id).ledgerAccountId,
      systemLedger: (name) => this.systemLedgers.get(name)!,
    };
  }

  private plan(cmd: Command, supersedes?: UUID): EntryDraft[] {
    const ctx = this.context();
    switch (cmd.type) {
      case 'opening_balance': {
        this.requireActiveAccount(cmd.accountId);
        if (this.openingDates.has(cmd.accountId)) {
          throw new DomainError('OPENING_EXISTS', 'Esta conta já tem saldo inicial; corrija o existente');
        }
        const earlier = this.entriesOfAccount(cmd.accountId).find((e) => e.settlementDate < cmd.date);
        if (earlier) {
          throw new DomainError('OPENING_AFTER_MOVEMENTS', 'Há movimentações anteriores à data do saldo inicial');
        }
        return [postOpeningBalance(cmd, ctx)];
      }
      case 'income':
        this.checkMovementDate(cmd.accountId, cmd.date);
        this.checkSplits(cmd.splits, 'income');
        this.checkExternalRef(cmd.externalRef, [cmd.accountId], supersedes);
        return [{ ...postIncome(cmd, ctx), externalRef: cmd.externalRef }];
      case 'expense':
        this.checkMovementDate(cmd.accountId, cmd.date);
        this.checkSplits(cmd.splits, 'expense');
        this.checkExternalRef(cmd.externalRef, [cmd.accountId], supersedes);
        return [{ ...postExpense(cmd, ctx), externalRef: cmd.externalRef }];
      case 'transfer':
        this.checkMovementDate(cmd.fromAccountId, cmd.date);
        this.checkMovementDate(cmd.toAccountId, cmd.date);
        this.checkExternalRef(cmd.externalRef, [cmd.fromAccountId, cmd.toAccountId], supersedes);
        return [{ ...postTransfer(cmd, ctx), externalRef: cmd.externalRef }];
      case 'card_purchase': {
        this.requireActiveCard(cmd.cardId);
        this.checkSplits(cmd.splits, 'expense');
        return [postCardPurchase(cmd, ctx)];
      }
      case 'card_payment': {
        const card = this.requireActiveCard(cmd.cardId);
        this.checkMovementDate(cmd.fromAccountId, cmd.date);
        const inv = this.invoices(card.id, cmd.date).find((i) => i.month === cmd.invoiceMonth);
        if (!inv) throw new DomainError('INVOICE_NOT_FOUND', 'Fatura não encontrada');
        if (inv.status === 'carried') throw new DomainError('INVOICE_CARRIED', 'O saldo desta fatura já foi levado para a fatura seguinte; pague a fatura atual');
        if (!inv.outstanding.isPositive()) throw new DomainError('INVOICE_PAID', 'Esta fatura não tem saldo a pagar');
        if (cmd.amount.compare(inv.outstanding) > 0) {
          throw new DomainError('PAYMENT_EXCEEDS', `Pagamento de ${cmd.amount.format()} maior que o saldo da fatura, ${inv.outstanding.format()}`);
        }
        const d = postCardPayment(cmd, ctx);
        d.description = `Pagamento da fatura ${card.name} (${monthLabel(cmd.invoiceMonth)})`;
        return [d];
      }
      case 'reversal': {
        const original = this.requireEntry(cmd.entryId);
        if (this.events.get(original.eventId)!.type === 'opening_balance') {
          throw new DomainError('REVERSE_OPENING', 'Saldo inicial não se estorna; use o ajuste de saldo inicial');
        }
        return [postReversal(original, this.reversalsOf(original.id), cmd.date, cmd.reason, cmd.amount)];
      }
      case 'investment_opening':
        this.requireActiveAccount(cmd.accountId);
        if (this.getAccount(cmd.accountId).type !== 'investment') throw new DomainError('NOT_INVESTMENT', 'Só contas de investimento');
        return [postInvestmentOpening(cmd, ctx)];
      case 'investment_redemption':
        if (this.getAccount(cmd.investmentAccountId).type !== 'investment') throw new DomainError('NOT_INVESTMENT', 'Só contas de investimento');
        this.checkMovementDate(cmd.toAccountId, cmd.date);
        this.requireCategory(cmd.incomeCategoryId);
        this.requireCategory(cmd.taxCategoryId);
        return [postInvestmentRedemption(cmd, ctx)];
      case 'void': {
        const original = this.requireEntry(cmd.entryId);
        const type = this.events.get(original.eventId)!.type;
        if (original.reversesEntryId) throw new DomainError('VOID_REVERSAL', 'Estornos e anulações não se excluem; exclua o lançamento original');
        if (type === 'opening_balance') throw new DomainError('VOID_OPENING', 'Saldo inicial não se exclui pelo diário');
        if (this.plans.has(original.id)) throw new DomainError('VOID_CARD', 'Compras no cartão se excluem na aba Cartões, para atualizar as faturas');
        const d = postReversal(original, this.reversalsOf(original.id), original.operationDate, cmd.reason);
        d.competence = original.competence;
        d.settlementDate = original.settlementDate;
        d.description = `Excluído: ${original.description}`;
        return [d];
      }
      case 'correction': {
        const original = this.requireEntry(cmd.entryId);
        if (original.reversesEntryId) throw new DomainError('CORRECT_REVERSAL', 'Corrija o lançamento original, não o estorno');
        if (this.reversedAmount(original.id).isPositive()) {
          throw new DomainError('ALREADY_REVERSED', 'Lançamento já estornado (total ou parcialmente) não pode ser corrigido');
        }
        const ev = this.events.get(original.eventId)!;
        if (ev.type === 'opening_balance') {
          throw new DomainError('CORRECT_OPENING', 'Use o comando de ajuste de saldo inicial');
        }
        if (ev.type === 'card_payment') throw new DomainError('CORRECT_PAYMENT', 'Pagamento de fatura não se edita; estorne e pague de novo');
        const isCard = this.plans.has(original.id);
        if (isCard !== (cmd.replacement.type === 'card_purchase')) {
          throw new DomainError('CORRECT_KIND', 'Compra no cartão só pode ser corrigida por outra compra no cartão');
        }
        // Diferente do estorno, a correção anula o original nas MESMAS datas e competência:
        // o lançamento estava errado desde a origem, então o histórico do mês é refeito.
        const reversal = postReversal(original, [], original.operationDate, cmd.reason);
        reversal.competence = original.competence;
        reversal.settlementDate = original.settlementDate;
        reversal.description = `Correção: ${original.description} (${cmd.reason})`;
        // Lançamento importado continua ligado à mesma linha do extrato depois de corrigido.
        const rep = !cmd.replacement.externalRef && original.externalRef
          ? { ...cmd.replacement, externalRef: original.externalRef }
          : cmd.replacement;
        const replacement = this.plan(rep, original.id);
        return [reversal, ...replacement];
      }
    }
  }

  private checkExternalRef(ref: ExternalRef | undefined, accounts: UUID[], supersedes?: UUID): void {
    if (!ref) return;
    if (!ref.externalId.trim()) throw new DomainError('EXTERNAL_ID', 'Identificador do extrato vazio');
    if (!accounts.includes(ref.accountId)) {
      throw new DomainError('EXTERNAL_ACCOUNT', 'A transação do extrato não pertence a esta conta');
    }
    const existing = this.externalIndex.get(refKey(ref));
    if (existing && existing !== supersedes) {
      throw new DomainError('DUPLICATE_IMPORT', 'Esta transação do extrato já foi importada ou conciliada');
    }
  }

  /**
   * Conciliação: liga um lançamento já existente a uma linha do extrato,
   * sem alterar o lançamento (que é imutável). Impede que a mesma linha
   * seja importada depois como lançamento novo.
   */
  reconcile(entryId: UUID, ref: ExternalRef, actor = 'user'): void {
    const entry = this.requireEntry(entryId);
    const acc = this.requireAccount(ref.accountId);
    if (!entry.lines.some((l) => l.ledgerAccountId === acc.ledgerAccountId)) {
      throw new DomainError('EXTERNAL_ACCOUNT', 'O lançamento não movimenta esta conta');
    }
    if (this.externalIndex.has(refKey(ref))) {
      throw new DomainError('DUPLICATE_IMPORT', 'Esta transação do extrato já foi importada ou conciliada');
    }
    if (this.reconciled.has(`${entryId}|${ref.accountId}`)) {
      throw new DomainError('ALREADY_RECONCILED', 'Este lançamento já está conciliado com outra linha do extrato');
    }
    this.externalIndex.set(refKey(ref), entryId);
    this.reconciled.add(`${entryId}|${ref.accountId}`);
    this.log(actor, 'reconcile', 'journal_entry', entryId, { ...ref });
  }

  /** Lançamento ligado a uma linha do extrato, se houver. */
  entryForExternal(ref: ExternalRef): UUID | undefined {
    return this.externalIndex.get(refKey(ref));
  }

  /** Ligações entre linhas de extrato e lançamentos (tabela statement_link). */
  listStatementLinks(): { accountId: UUID; externalId: string; entryId: UUID; kind: 'imported' | 'reconciled' }[] {
    return [...this.externalIndex.entries()].map(([k, entryId]) => {
      const i = k.indexOf('|');
      const accountId = k.slice(0, i), externalId = k.slice(i + 1);
      const e = this.entries.get(entryId)!;
      const kind = e.externalRef && e.externalRef.accountId === accountId && e.externalRef.externalId === externalId ? 'imported' : 'reconciled';
      return { accountId, externalId, entryId, kind };
    });
  }

  openingDate(accountId: UUID): LocalDate | undefined {
    return this.openingDates.get(accountId);
  }

  isReconciled(entryId: UUID, accountId: UUID): boolean {
    return this.reconciled.has(`${entryId}|${accountId}`);
  }

  private checkMovementDate(accountId: UUID, d: LocalDate): void {
    this.requireActiveAccount(accountId);
    const opening = this.openingDates.get(accountId);
    if (opening && d < opening) {
      throw new DomainError('BEFORE_OPENING', 'Movimentação anterior ao saldo inicial da conta');
    }
  }

  private checkSplits(splits: CategorySplit[], kind: 'income' | 'expense'): void {
    const seen = new Set<UUID>();
    for (const s of splits) {
      const cat = this.requireCategory(s.categoryId);
      if (cat.kind !== kind) throw new DomainError('CATEGORY_KIND', `Categoria "${cat.name}" não é de ${kind === 'income' ? 'receita' : 'despesa'}`);
      if (cat.archived) throw new DomainError('CATEGORY_ARCHIVED', `Categoria "${cat.name}" está arquivada`);
      if (seen.has(cat.id)) throw new DomainError('DUPLICATE_SPLIT', 'Categoria repetida na divisão');
      seen.add(cat.id);
    }
  }

  // ---------- Consultas (todas derivadas do razão) ----------

  private requireAccount(id: UUID): FinancialAccount {
    const a = this.accounts.get(id);
    if (!a) throw new DomainError('ACCOUNT_NOT_FOUND', 'Conta não encontrada');
    return a;
  }

  private requireActiveAccount(id: UUID): FinancialAccount {
    const a = this.requireAccount(id);
    if (!a.active) throw new DomainError('ACCOUNT_INACTIVE', `Conta "${a.name}" está inativa`);
    return a;
  }

  private requireCategory(id: UUID): Category {
    const c = this.categories.get(id);
    if (!c) throw new DomainError('CATEGORY_NOT_FOUND', 'Categoria não encontrada');
    return c;
  }

  private requireEntry(id: UUID): JournalEntry {
    const e = this.entries.get(id);
    if (!e) throw new DomainError('ENTRY_NOT_FOUND', 'Lançamento não encontrado');
    return e;
  }

  private childrenOf(id: UUID): Category[] {
    return [...this.categories.values()].filter((c) => c.parentId === id);
  }

  private entriesOfAccount(accountId: UUID): JournalEntry[] {
    const ledgerId = this.requireAccount(accountId).ledgerAccountId;
    return [...this.entries.values()].filter((e) => e.lines.some((l) => l.ledgerAccountId === ledgerId));
  }

  private reversalsOf(entryId: UUID): JournalEntry[] {
    return [...this.entries.values()].filter((e) => e.reversesEntryId === entryId);
  }

  eventTypeOf(entryId: UUID): FinancialEvent['type'] {
    return this.events.get(this.requireEntry(entryId).eventId)!.type;
  }

  /** Lançamento excluído (anulado) pelo usuário? */
  isVoided(entryId: UUID): boolean {
    return this.reversalsOf(entryId).some((r) => this.events.get(r.eventId)!.type === 'void');
  }

  /** Quanto do lançamento foi estornado/anulado por registros com data anterior a `before` (todos, se omitido). */
  reversedAmountBefore(entryId: UUID, before?: LocalDate): Money {
    return Money.sum(this.reversalsOf(entryId).filter((r) => !before || r.settlementDate < before).map(entryAmount), this.currency);
  }

  reversedAmount(entryId: UUID): Money {
    return Money.sum(this.reversalsOf(entryId).map(entryAmount), this.currency);
  }

  getAccount(id: UUID): FinancialAccount {
    return { ...this.requireAccount(id) };
  }

  listAccounts(): FinancialAccount[] {
    return [...this.accounts.values()].map((a) => ({ ...a }));
  }

  listEntries(): readonly JournalEntry[] {
    return [...this.entries.values()];
  }

  listEvents(): readonly FinancialEvent[] {
    return [...this.events.values()];
  }

  listLedgers(): readonly LedgerAccount[] {
    return [...this.ledgers.values()];
  }

  listCategories(): readonly Category[] {
    return [...this.categories.values()];
  }

  /** Saldo real: linhas liquidadas até a data (inclusive). */
  balance(accountId: UUID, upTo?: LocalDate): Money {
    const ledgerId = this.requireAccount(accountId).ledgerAccountId;
    return this.sumLines((e) => !upTo || e.settlementDate <= upTo, (l) => l.ledgerAccountId === ledgerId);
  }

  /** Saldo consolidado das contas incluídas na visão (opcionalmente só as disponíveis). */
  consolidatedBalance(upTo?: LocalDate, opts: { onlyAvailable?: boolean } = {}): Money {
    const ledgerIds = new Set(
      [...this.accounts.values()]
        .filter((a) => a.includeInConsolidated && (!opts.onlyAvailable || a.countsAsAvailable))
        .map((a) => a.ledgerAccountId),
    );
    return this.sumLines((e) => !upTo || e.settlementDate <= upTo, (l) => ledgerIds.has(l.ledgerAccountId));
  }

  /**
   * Resultado do mês. Por competência usa o mês de reconhecimento;
   * por caixa usa o mês em que o dinheiro se moveu.
   */
  monthlyResult(month: Competence, basis: 'competence' | 'cash' = 'competence') {
    const inMonth = (e: JournalEntry) =>
      basis === 'competence' ? e.competence === month : competenceOf(e.settlementDate) === month;
    const incomeId = this.systemLedgers.get('income')!;
    const expenseId = this.systemLedgers.get('expense')!;
    const income = this.sumLines(inMonth, (l) => l.ledgerAccountId === incomeId).neg();
    const expense = this.sumLines(inMonth, (l) => l.ledgerAccountId === expenseId);
    return { income, expense, result: income.sub(expense) };
  }

  /**
   * Gasto por categoria no mês, com hierarquia sem dupla contagem:
   * cada linha soma na sua própria categoria e uma única vez no pai.
   */
  spendingByCategory(month: Competence): Map<UUID, { own: Money; total: Money }> {
    const expenseId = this.systemLedgers.get('expense')!;
    const out = new Map<UUID, { own: Money; total: Money }>();
    const bucket = (id: UUID) => {
      if (!out.has(id)) out.set(id, { own: Money.zero(this.currency), total: Money.zero(this.currency) });
      return out.get(id)!;
    };
    for (const e of this.entries.values()) {
      if (e.competence !== month) continue;
      for (const l of e.lines) {
        if (l.ledgerAccountId !== expenseId || !l.categoryId) continue;
        const cat = this.requireCategory(l.categoryId);
        const own = bucket(cat.id);
        own.own = own.own.add(l.amount);
        own.total = own.total.add(l.amount);
        if (cat.parentId) {
          const parent = bucket(cat.parentId);
          parent.total = parent.total.add(l.amount);
        }
      }
    }
    return out;
  }

  /** Patrimônio líquido confirmado = ativos − passivos. */
  netWorth(upTo?: LocalDate): { assets: Money; liabilities: Money; netWorth: Money } {
    const kinds = new Map([...this.ledgers.values()].map((l) => [l.id, l.kind]));
    const when = (e: JournalEntry) => !upTo || e.settlementDate <= upTo;
    const assets = this.sumLines(when, (l) => kinds.get(l.ledgerAccountId) === 'asset');
    const liabilities = this.sumLines(when, (l) => kinds.get(l.ledgerAccountId) === 'liability').neg();
    return { assets, liabilities, netWorth: assets.sub(liabilities) };
  }

  /** Balancete: a soma de todas as linhas do razão deve ser zero. */
  trialBalance(): Money {
    return this.sumLines(() => true, () => true);
  }

  /** Saldo real ao fim de cada dia do mês (base do calendário para dias passados). */
  dailyRealBalances(month: Competence, accountId?: UUID): { date: LocalDate; balance: Money }[] {
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const out: { date: LocalDate; balance: Money }[] = [];
    for (let d = 1; d <= last; d++) {
      const day = `${month}-${String(d).padStart(2, '0')}` as LocalDate;
      out.push({
        date: day,
        balance: accountId ? this.balance(accountId, day) : this.consolidatedBalance(day),
      });
    }
    return out;
  }

  private sumLines(
    entryFilter: (e: JournalEntry) => boolean,
    lineFilter: (l: JournalEntry['lines'][number]) => boolean,
  ): Money {
    let total = 0n;
    for (const e of this.entries.values()) {
      if (!entryFilter(e)) continue;
      for (const l of e.lines) if (lineFilter(l)) total += l.amount.cents;
    }
    return Money.fromCents(total, this.currency);
  }

  // ---------- Lançamentos controlados por módulos ----------

  /** Marca um lançamento como controlado por um módulo (só ele exclui/estorna/corrige). */
  manage(entryId: UUID, owner: string): void {
    this.requireEntry(entryId);
    this.managed.set(entryId, owner);
  }

  managedBy(entryId: UUID): string | undefined {
    return this.managed.get(entryId);
  }

  // ---------- Fotografia do estado (salvar e restaurar) ----------

  private static readonly SNAPSHOT_FIELDS = [
    'ledgers', 'systemLedgers', 'accounts', 'categories', 'entries', 'events', 'idempotency', 'openingDates',
    'externalIndex', 'reconciled', 'audit', 'cards', 'plans', 'credits', 'payments', 'holidays', 'goals', 'goalMoves', 'managed',
  ] as const;

  /** Estado completo em JSON puro (sem perdas: centavos, Map e Set preservados). */
  toSnapshot(): { v: 1; currency: string; householdId: UUID; data: Record<string, unknown> } {
    const data: Record<string, unknown> = {};
    const self = this as unknown as Record<string, unknown>;
    for (const f of FinancialLedger.SNAPSHOT_FIELDS) data[f] = encode(self[f]);
    return { v: 1, currency: this.currency, householdId: this.householdId, data };
  }

  static fromSnapshot(snap: { v: number; currency: string; householdId: UUID; data: Record<string, unknown> }): FinancialLedger {
    if (snap.v !== 1) throw new DomainError('SNAPSHOT_VERSION', `Versão de dados desconhecida: ${snap.v}`);
    const L = new FinancialLedger(snap.currency, snap.householdId);
    const self = L as unknown as Record<string, unknown>;
    for (const f of FinancialLedger.SNAPSHOT_FIELDS) {
      if (!(f in snap.data)) continue;
      const val = decode(snap.data[f]);
      const target = self[f];
      if (target instanceof Map) {
        target.clear();
        for (const [k, x] of val as Map<unknown, unknown>) target.set(k, x);
      } else if (target instanceof Set) {
        target.clear();
        for (const x of val as Set<unknown>) target.add(x);
      } else if (Array.isArray(target)) {
        target.length = 0;
        target.push(...(val as unknown[]));
      }
    }
    // Lançamentos continuam imutáveis depois de restaurados.
    for (const [id, e] of L.entries) {
      L.entries.set(id, Object.freeze({ ...e, lines: Object.freeze(e.lines.map((l) => Object.freeze({ ...l }))) as unknown as JournalEntry['lines'] }));
    }
    for (const [id, ev] of L.events) L.events.set(id, Object.freeze({ ...ev }));
    return L;
  }
}
