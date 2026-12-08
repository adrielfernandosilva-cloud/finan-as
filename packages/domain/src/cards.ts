/**
 * Regras de calendário do cartão de crédito: em qual fatura cada compra entra,
 * quando cada fatura fecha e vence, e como as faturas são compostas.
 *
 * A fatura é identificada pelo mês em que FECHA ("2026-12" = fecha em dezembro).
 * Compra feita no dia do fechamento ou depois já entra na fatura seguinte;
 * por isso o "melhor dia de compra" é o próprio dia de fechamento.
 */
import { Money } from './money.ts';
import { addDays, competenceOf, isWeekend, type Competence, type LocalDate } from './dates.ts';
import type { UUID } from './types.ts';

export interface CardCalendar {
  closingDay: number;
  dueDay: number;
}

function dayIn(month: Competence, day: number): LocalDate {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}` as LocalDate;
}

export function shiftMonth(month: Competence, n: number): Competence {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7) as Competence;
}

export function closingDate(card: CardCalendar, month: Competence): LocalDate {
  return dayIn(month, card.closingDay);
}

/** Vencimento nominal: no mesmo mês do fechamento se o dia for depois dele; senão, no mês seguinte. */
export function dueDate(card: CardCalendar, month: Competence): LocalDate {
  return dayIn(card.dueDay > card.closingDay ? month : shiftMonth(month, 1), card.dueDay);
}

/** Data em que o dinheiro efetivamente sai: vencimento em fim de semana ou feriado vai para o próximo dia útil. */
export function paymentDate(card: CardCalendar, month: Competence, holidays: ReadonlySet<string> = new Set()): LocalDate {
  let d = dueDate(card, month);
  while (isWeekend(d) || holidays.has(d)) d = addDays(d, 1);
  return d;
}

/** Fatura que recebe uma compra feita em `d`. */
export function invoiceMonthFor(card: CardCalendar, d: LocalDate): Competence {
  const m = competenceOf(d);
  return d < closingDate(card, m) ? m : shiftMonth(m, 1);
}

export type InvoiceStatus =
  | 'future'   // ainda nem começou a receber compras (só parcelas já agendadas)
  | 'open'     // recebendo compras
  | 'closed'   // fechada, aguardando pagamento até o vencimento
  | 'overdue'  // vencida sem pagamento total
  | 'paid'     // paga
  | 'carried'  // saldo não pago foi levado para a fatura seguinte
  | 'empty';   // sem valor a pagar

export interface InvoiceLine {
  kind: 'installment' | 'credit' | 'carry';
  description: string;
  amount: Money;
  purchaseDate?: LocalDate;
  planId?: UUID;
  number?: number;
  count?: number;
}

export interface Invoice {
  cardId: UUID;
  month: Competence;
  closingDate: LocalDate;
  dueDate: LocalDate;
  paymentDate: LocalDate;
  lines: InvoiceLine[];
  total: Money;
  paid: Money;
  /** Parte do saldo levada para a fatura seguinte (positivo = dívida, negativo = crédito). */
  carriedOut: Money;
  outstanding: Money;
  status: InvoiceStatus;
  paidAt?: LocalDate;
}
