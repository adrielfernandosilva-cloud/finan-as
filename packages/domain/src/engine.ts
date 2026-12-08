/**
 * Regras de lançamento: funções puras que transformam um comando em linhas
 * contábeis balanceadas. Não acessam armazenamento; recebem o que precisam.
 */
import { Money } from './money.ts';
import { competenceOf, type Competence, type LocalDate } from './dates.ts';
import type {
  CardPaymentCmd,
  CardPurchaseCmd,
  ExpenseCmd,
  InvestmentOpeningCmd,
  InvestmentRedemptionCmd,
  IncomeCmd,
  OpeningBalanceCmd,
  TransferCmd,
} from './commands.ts';
import type { JournalEntry, JournalLine, UUID } from './types.ts';

export class DomainError extends Error {
  override name = 'DomainError';
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** O mínimo que as regras precisam saber sobre o estado. */
export interface PostingContext {
  ledgerOf(financialAccountId: UUID): UUID;
  cardLedgerOf(cardId: UUID): UUID;
  systemLedger(name: 'opening_equity' | 'income' | 'expense'): UUID;
}

export interface EntryDraft {
  operationDate: LocalDate;
  competence: Competence;
  settlementDate: LocalDate;
  description: string;
  lines: JournalLine[];
  reversesEntryId?: UUID;
  externalRef?: import('./types.ts').ExternalRef;
}

export function assertBalanced(lines: JournalLine[]): void {
  if (lines.length < 2) throw new DomainError('UNBALANCED', 'Lançamento precisa de ao menos duas linhas');
  const total = Money.sum(lines.map((l) => l.amount), lines[0].amount.currency);
  if (!total.isZero()) {
    throw new DomainError('UNBALANCED', `Lançamento desbalanceado em ${total.format()}`);
  }
  if (lines.some((l) => l.amount.isZero())) {
    throw new DomainError('ZERO_LINE', 'Linha com valor zero');
  }
}

function positiveSplits(splits: { amount: Money }[]): Money {
  if (splits.length === 0) throw new DomainError('NO_SPLITS', 'Informe ao menos uma categoria');
  for (const s of splits) {
    if (!s.amount.isPositive()) throw new DomainError('NON_POSITIVE', 'Valores devem ser positivos');
  }
  return Money.sum(splits.map((s) => s.amount), splits[0].amount.currency);
}

export function postOpeningBalance(cmd: OpeningBalanceCmd, ctx: PostingContext): EntryDraft {
  if (cmd.amount.isZero()) throw new DomainError('ZERO_AMOUNT', 'Saldo inicial zero não gera lançamento');
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.ledgerOf(cmd.accountId), amount: cmd.amount },
    { ledgerAccountId: ctx.systemLedger('opening_equity'), amount: cmd.amount.neg() },
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: 'Saldo inicial',
    lines,
  };
}

export function postIncome(cmd: IncomeCmd, ctx: PostingContext): EntryDraft {
  const total = positiveSplits(cmd.splits);
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.ledgerOf(cmd.accountId), amount: total },
    ...cmd.splits.map((s) => ({
      ledgerAccountId: ctx.systemLedger('income'),
      amount: s.amount.neg(),
      categoryId: s.categoryId,
    })),
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: cmd.competence ?? competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: cmd.description,
    lines,
  };
}

export function postExpense(cmd: ExpenseCmd, ctx: PostingContext): EntryDraft {
  const total = positiveSplits(cmd.splits);
  const lines: JournalLine[] = [
    ...cmd.splits.map((s) => ({
      ledgerAccountId: ctx.systemLedger('expense'),
      amount: s.amount,
      categoryId: s.categoryId,
    })),
    { ledgerAccountId: ctx.ledgerOf(cmd.accountId), amount: total.neg() },
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: cmd.competence ?? competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: cmd.description,
    lines,
  };
}

export function postTransfer(cmd: TransferCmd, ctx: PostingContext): EntryDraft {
  if (cmd.fromAccountId === cmd.toAccountId) {
    throw new DomainError('SAME_ACCOUNT', 'Origem e destino são a mesma conta');
  }
  if (!cmd.amount.isPositive()) throw new DomainError('NON_POSITIVE', 'Valor deve ser positivo');
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.ledgerOf(cmd.toAccountId), amount: cmd.amount },
    { ledgerAccountId: ctx.ledgerOf(cmd.fromAccountId), amount: cmd.amount.neg() },
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: cmd.description ?? 'Transferência entre contas',
    lines,
  };
}

/**
 * Compra no cartão: reconhece a despesa (total, na competência da compra) e a dívida
 * com o cartão. Não mexe em nenhuma conta bancária: o dinheiro só sai no pagamento da fatura.
 */
export function postCardPurchase(cmd: CardPurchaseCmd, ctx: PostingContext): EntryDraft {
  const total = positiveSplits(cmd.splits);
  if (!Number.isInteger(cmd.installments) || cmd.installments < 1 || cmd.installments > 48) {
    throw new DomainError('INSTALLMENTS', 'Parcelas devem ser de 1 a 48');
  }
  if (total.cents < BigInt(cmd.installments)) throw new DomainError('INSTALLMENTS', 'Valor menor que um centavo por parcela');
  const lines: JournalLine[] = [
    ...cmd.splits.map((s) => ({ ledgerAccountId: ctx.systemLedger('expense'), amount: s.amount, categoryId: s.categoryId })),
    { ledgerAccountId: ctx.cardLedgerOf(cmd.cardId), amount: total.neg() },
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: cmd.description,
    lines,
  };
}

/** Pagamento de fatura: reduz a conta e a dívida do cartão. Não é uma segunda despesa. */
export function postCardPayment(cmd: CardPaymentCmd, ctx: PostingContext): EntryDraft {
  if (!cmd.amount.isPositive()) throw new DomainError('NON_POSITIVE', 'Valor do pagamento deve ser positivo');
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.cardLedgerOf(cmd.cardId), amount: cmd.amount },
    { ledgerAccountId: ctx.ledgerOf(cmd.fromAccountId), amount: cmd.amount.neg() },
  ];
  assertBalanced(lines);
  return {
    operationDate: cmd.date,
    competence: competenceOf(cmd.date),
    settlementDate: cmd.date,
    description: 'Pagamento de fatura',
    lines,
  };
}

/** Soma do lado devedor de um lançamento: o "valor" do lançamento. */
export function entryAmount(entry: Pick<JournalEntry, 'lines'>): Money {
  const debits = entry.lines.filter((l) => l.amount.isPositive()).map((l) => l.amount);
  return Money.sum(debits, entry.lines[0].amount.currency);
}

/**
 * Distribui `target` entre as linhas de um lado, proporcionalmente, com soma
 * exata (método dos maiores restos). Nenhuma linha recebe mais do que tem,
 * então um estorno parcial nunca inverte o sinal de uma linha.
 */
function prorateSide(lines: JournalLine[], sideTotal: Money, target: Money): JournalLine[] {
  const T = sideTotal.cents < 0n ? -sideTotal.cents : sideTotal.cents;
  const t = target.cents < 0n ? -target.cents : target.cents;
  const sign = target.cents < 0n ? -1n : 1n;
  const shares = lines.map((l, i) => {
    const x = l.amount.cents < 0n ? -l.amount.cents : l.amount.cents;
    return { i, floor: (x * t) / T, rem: (x * t) % T };
  });
  let residual = t - shares.reduce((acc, s) => acc + s.floor, 0n);
  const order = [...shares].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (const s of order) {
    if (residual === 0n) break;
    if (s.rem > 0n) {
      s.floor += 1n;
      residual -= 1n;
    }
  }
  if (residual !== 0n) throw new DomainError('PRORATION', 'Falha interna no rateio');
  return shares
    .map((s) => ({ ...lines[s.i], amount: Money.fromCents(s.floor * sign, target.currency) }))
    .filter((l) => !l.amount.isZero());
}

/**
 * Estorno total ou parcial: linhas invertidas, mesmas contas e categorias.
 * Reconhecido no mês do estorno (decisão adotada: devolve consumo no mês do estorno).
 */
/**
 * Quanto de cada linha do original ainda não foi estornado.
 * Estornos parciais sucessivos são proporcionais ao que resta em cada linha,
 * de modo que o último estorno zera exatamente cada conta e categoria.
 */
export function remainingLines(original: JournalEntry, priorReversals: JournalEntry[]): JournalLine[] {
  const keyOf = (l: JournalLine) => `${l.ledgerAccountId}|${l.categoryId ?? ''}`;
  const reversed = new Map<string, bigint>();
  for (const r of priorReversals) {
    for (const l of r.lines) reversed.set(keyOf(l), (reversed.get(keyOf(l)) ?? 0n) + l.amount.cents);
  }
  return original.lines
    .map((l) => ({ ...l, amount: Money.fromCents(l.amount.cents + (reversed.get(keyOf(l)) ?? 0n), l.amount.currency) }))
    .filter((l) => !l.amount.isZero());
}

export function postReversal(
  original: JournalEntry,
  priorReversals: JournalEntry[],
  date: LocalDate,
  reason: string,
  amount?: Money,
): EntryDraft {
  if (original.reversesEntryId) {
    throw new DomainError('REVERSE_REVERSAL', 'Um estorno não pode ser estornado; corrija o lançamento original');
  }
  if (date < original.operationDate) {
    throw new DomainError('REVERSAL_BEFORE_ORIGINAL', 'O estorno não pode ser anterior ao lançamento original');
  }
  const open = remainingLines(original, priorReversals);
  if (open.length === 0) throw new DomainError('REVERSAL_EXCEEDS', 'Lançamento já totalmente estornado');
  const remaining = entryAmount({ lines: open });
  const target = amount ?? remaining;
  if (!target.isPositive()) throw new DomainError('NON_POSITIVE', 'Valor do estorno deve ser positivo');
  if (target.compare(remaining) > 0) {
    throw new DomainError(
      'REVERSAL_EXCEEDS',
      `Estorno de ${target.format()} excede o saldo estornável de ${remaining.format()}`,
    );
  }

  let lines: JournalLine[];
  if (target.equals(remaining)) {
    lines = open.map((l) => ({ ...l, amount: l.amount.neg() }));
  } else {
    const debits = open.filter((l) => l.amount.isPositive());
    const credits = open.filter((l) => l.amount.isNegative());
    lines = [
      ...prorateSide(debits, remaining, target),
      ...prorateSide(credits, remaining.neg(), target.neg()),
    ].map((l) => ({ ...l, amount: l.amount.neg() }));
  }
  assertBalanced(lines);
  return {
    operationDate: date,
    competence: competenceOf(date),
    settlementDate: date,
    description: `Estorno: ${original.description} (${reason})`,
    lines,
    reversesEntryId: original.id,
  };
}

export function postInvestmentOpening(cmd: InvestmentOpeningCmd, ctx: PostingContext): EntryDraft {
  if (!cmd.amount.isPositive()) throw new DomainError('NON_POSITIVE', 'Valor deve ser positivo');
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.ledgerOf(cmd.accountId), amount: cmd.amount },
    { ledgerAccountId: ctx.systemLedger('opening_equity'), amount: cmd.amount.neg() },
  ];
  return { operationDate: cmd.date, competence: competenceOf(cmd.date), settlementDate: cmd.date, description: cmd.description, lines };
}

export function postInvestmentRedemption(cmd: InvestmentRedemptionCmd, ctx: PostingContext): EntryDraft {
  if (!cmd.principal.isPositive()) throw new DomainError('NON_POSITIVE', 'Principal do resgate deve ser positivo');
  if (cmd.grossYield.isNegative() || cmd.taxes.isNegative()) throw new DomainError('NON_POSITIVE', 'Valores negativos no resgate');
  if (cmd.taxes.compare(cmd.grossYield) > 0) throw new DomainError('TAX_EXCEEDS', 'Impostos maiores que o rendimento');
  const net = cmd.principal.add(cmd.grossYield).sub(cmd.taxes);
  const lines: JournalLine[] = [
    { ledgerAccountId: ctx.ledgerOf(cmd.toAccountId), amount: net },
    { ledgerAccountId: ctx.ledgerOf(cmd.investmentAccountId), amount: cmd.principal.neg() },
  ];
  if (cmd.taxes.isPositive()) lines.push({ ledgerAccountId: ctx.systemLedger('expense'), amount: cmd.taxes, categoryId: cmd.taxCategoryId });
  if (cmd.grossYield.isPositive()) lines.push({ ledgerAccountId: ctx.systemLedger('income'), amount: cmd.grossYield.neg(), categoryId: cmd.incomeCategoryId });
  assertBalanced(lines);
  return { operationDate: cmd.date, competence: competenceOf(cmd.date), settlementDate: cmd.date, description: cmd.description, lines };
}
