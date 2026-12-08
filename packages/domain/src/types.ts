import type { Money } from './money.ts';
import type { Competence, LocalDate } from './dates.ts';

export type UUID = string;

/** Natureza da conta contábil interna. Convenção: débito positivo, crédito negativo. */
export type LedgerKind = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

/** Contas do sistema que existem uma vez por household. */
export type SystemLedger =
  | 'opening_equity'
  | 'income'
  | 'expense'
  | 'unrealized_gain';

export interface LedgerAccount {
  id: UUID;
  householdId: UUID;
  kind: LedgerKind;
  name: string;
  system?: SystemLedger;
  financialAccountId?: UUID;
  /** Conta de passivo de um cartão de crédito. */
  cardId?: UUID;
}

export type FinancialAccountType =
  | 'checking'
  | 'savings'
  | 'cash'
  | 'digital_wallet'
  | 'investment'
  | 'other';

export interface FinancialAccount {
  id: UUID;
  householdId: UUID;
  name: string;
  type: FinancialAccountType;
  institution?: string;
  currency: string;
  /** Entra no saldo consolidado. */
  includeInConsolidated: boolean;
  /** Conta como dinheiro disponível (decisão: poupança fora por padrão). */
  countsAsAvailable: boolean;
  active: boolean;
  ledgerAccountId: UUID;
}

export interface Category {
  id: UUID;
  householdId: UUID;
  name: string;
  parentId?: UUID;
  kind: 'income' | 'expense';
  /** Cor de exibição (#rrggbb). Subcategorias herdam a da principal quando não têm. */
  color?: string;
  archived: boolean;
}

export interface JournalLine {
  ledgerAccountId: UUID;
  /** Positivo = débito, negativo = crédito. */
  amount: Money;
  categoryId?: UUID;
}

/** Identificador da transação no extrato do banco, por conta (ex.: FITID do OFX). */
export interface ExternalRef {
  accountId: UUID;
  externalId: string;
}

export interface JournalEntry {
  id: UUID;
  householdId: UUID;
  eventId: UUID;
  /** Data em que o fato ocorreu. */
  operationDate: LocalDate;
  /** Mês de reconhecimento (resultado por competência). */
  competence: Competence;
  /** Data em que o dinheiro efetivamente se moveu (resultado por caixa, saldo real). */
  settlementDate: LocalDate;
  description: string;
  lines: JournalLine[];
  reversesEntryId?: UUID;
  /** Presente quando o lançamento veio de um extrato importado. */
  externalRef?: ExternalRef;
  createdAt: string;
}

export type EventType =
  | 'opening_balance'
  | 'income'
  | 'expense'
  | 'transfer'
  | 'reversal'
  | 'correction'
  | 'card_purchase'
  | 'card_payment'
  | 'void'
  | 'investment_opening'
  | 'investment_redemption';

/** Objetivo financeiro: separa (sem mover) parte do dinheiro de uma conta. */
export interface FinancialGoal {
  id: UUID;
  householdId: UUID;
  name: string;
  /** Nome do ícone (casa, carro, viagem, reserva, estudo, presente, saude, tecnologia, outro). */
  icon: string;
  target: Money;
  /** Prazo opcional. */
  deadline?: LocalDate;
  /** Conta onde o dinheiro da meta está guardado. */
  accountId: UUID;
  /** Quanto pretende guardar por mês (reserva planejada; reduz o "pode gastar", não é consumo). */
  monthlyPlan?: Money;
  createdOn: LocalDate;
  archived: boolean;
}

/** Aporte (positivo) ou retirada (negativa) numa meta. */
export interface GoalMovement {
  id: UUID;
  goalId: UUID;
  amount: Money;
  date: LocalDate;
  note?: string;
}

export interface CreditCard {
  id: UUID;
  householdId: UUID;
  name: string;
  limit: Money;
  closingDay: number;
  dueDay: number;
  /** Conta de onde a fatura costuma ser paga (usada na previsão). */
  paymentAccountId: UUID;
  ledgerAccountId: UUID;
  active: boolean;
}

export interface InstallmentItem {
  number: number;
  amount: Money;
  invoiceMonth: Competence;
  /** Parcela retirada das faturas por exclusão ou edição da compra. */
  removed: boolean;
  /** Dia em que foi retirada (para reconstruir as faturas como eram antes). */
  removedOn?: LocalDate;
}

/** Plano de parcelas de uma compra no cartão (à vista = 1 parcela). id = id do lançamento da compra. */
export interface InstallmentPlan {
  id: UUID;
  cardId: UUID;
  description: string;
  purchaseDate: LocalDate;
  total: Money;
  count: number;
  categoryIds: UUID[];
  items: InstallmentItem[];
  /** Desde quando o sistema conhece a compra (data da compra, ou da edição que a criou). */
  visibleFrom: LocalDate;
}

/** Crédito lançado numa fatura (estorno, devolução). Valor negativo. */
export interface CardInvoiceCredit {
  entryId: UUID;
  cardId: UUID;
  invoiceMonth: Competence;
  amount: Money;
  description: string;
  date: LocalDate;
}

export interface CardPayment {
  entryId: UUID;
  cardId: UUID;
  invoiceMonth: Competence;
  amount: Money;
  date: LocalDate;
  accountId: UUID;
}

export type PaymentMethod = 'pix' | 'debit' | 'cash' | 'boleto' | 'ted' | 'other';

export interface FinancialEvent {
  id: UUID;
  householdId: UUID;
  type: EventType;
  description: string;
  idempotencyKey: string;
  entryIds: UUID[];
  createdAt: string;
  notes?: string;
}

export interface AuditRecord {
  id: UUID;
  householdId: UUID;
  at: string;
  actor: string;
  action: string;
  entity: string;
  entityId: UUID;
  before?: unknown;
  after?: unknown;
}
