import type { Money } from './money.ts';
import type { Competence, LocalDate } from './dates.ts';
import type { ExternalRef, PaymentMethod, UUID } from './types.ts';

/** Comandos que o usuário (via API) envia ao motor. Cada um vira um FinancialEvent. */

export interface OpeningBalanceCmd {
  type: 'opening_balance';
  accountId: UUID;
  amount: Money; // pode ser negativo (conta já no cheque especial)
  date: LocalDate;
}

export interface CategorySplit {
  categoryId: UUID;
  amount: Money;
}

export interface IncomeCmd {
  type: 'income';
  accountId: UUID;
  date: LocalDate;
  competence?: Competence;
  description: string;
  splits: CategorySplit[];
  notes?: string;
  externalRef?: ExternalRef;
}

export interface ExpenseCmd {
  type: 'expense';
  accountId: UUID;
  date: LocalDate;
  competence?: Competence;
  description: string;
  paymentMethod: PaymentMethod;
  splits: CategorySplit[];
  notes?: string;
  externalRef?: ExternalRef;
}

export interface TransferCmd {
  type: 'transfer';
  fromAccountId: UUID;
  toAccountId: UUID;
  amount: Money;
  date: LocalDate;
  description?: string;
  externalRef?: ExternalRef;
}

/** Compra no cartão de crédito, à vista (installments = 1) ou parcelada. */
export interface CardPurchaseCmd {
  type: 'card_purchase';
  cardId: UUID;
  date: LocalDate;
  description: string;
  splits: CategorySplit[];
  installments: number;
  notes?: string;
  externalRef?: ExternalRef;
}

/** Pagamento (total ou parcial) de uma fatura, saindo de uma conta. */
export interface CardPaymentCmd {
  type: 'card_payment';
  cardId: UUID;
  invoiceMonth: Competence;
  fromAccountId: UUID;
  amount: Money;
  date: LocalDate;
}

/** Estorno: total ou parcial de um lançamento existente. */
export interface ReversalCmd {
  type: 'reversal';
  entryId: UUID;
  date: LocalDate;
  /** Se omitido, estorna o total. */
  amount?: Money;
  reason: string;
}

/**
 * Exclusão: anula o lançamento na mesma data e competência, como se não tivesse existido.
 * Nada é apagado do razão; a anulação é um registro novo, rastreável e reversível.
 */
export interface VoidCmd {
  type: 'void';
  entryId: UUID;
  reason: string;
}

/** Correção: reverte o lançamento original e grava o novo no lugar. */
export interface CorrectionCmd {
  type: 'correction';
  entryId: UUID;
  replacement: IncomeCmd | ExpenseCmd | TransferCmd | CardPurchaseCmd;
  reason: string;
  /** Dia em que a edição é feita (padrão: data do original). Decide se as parcelas já faturadas viram crédito. */
  effectiveDate?: LocalDate;
}

/** Investimento que já existia antes de usar o app: entra no patrimônio sem sair de nenhuma conta. */
export interface InvestmentOpeningCmd {
  type: 'investment_opening';
  accountId: UUID;
  amount: Money;
  date: LocalDate;
  description: string;
}

/**
 * Resgate: o principal volta como transferência; o rendimento bruto é receita e o
 * IR/IOF retido é despesa, ambos reconhecidos só agora (no resgate).
 */
export interface InvestmentRedemptionCmd {
  type: 'investment_redemption';
  investmentAccountId: UUID;
  toAccountId: UUID;
  date: LocalDate;
  principal: Money;
  grossYield: Money;
  taxes: Money;
  incomeCategoryId: UUID;
  taxCategoryId: UUID;
  description: string;
}

export type Command =
  | OpeningBalanceCmd
  | IncomeCmd
  | ExpenseCmd
  | TransferCmd
  | ReversalCmd
  | CorrectionCmd
  | CardPurchaseCmd
  | CardPaymentCmd
  | VoidCmd
  | InvestmentOpeningCmd
  | InvestmentRedemptionCmd;
