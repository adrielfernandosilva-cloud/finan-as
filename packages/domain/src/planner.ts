/**
 * Resumo diário inteligente: quanto entrou, quanto foi gasto, quanto ainda se pode gastar
 * e quanto está sendo economizado, dia a dia. Tudo derivado do razão; nada é gravado.
 *
 * Definições (as mesmas em toda a aplicação, para nunca contar duas vezes):
 *  - Entrada (E): receitas reconhecidas no dia.
 *  - Gasto (G): consumo do dia. À vista: no dia. No cartão: parcela por parcela, cada uma no
 *    mesmo dia do mês da compra (à vista = 1 parcela, no dia da compra). Estornos e exclusões
 *    descontam no dia em que acontecem. Pagamento de fatura NÃO é gasto: só quita compras já contadas.
 *  - Saldo: dinheiro disponível real no fim do dia (contas marcadas como disponíveis).
 *    Compra no cartão não mexe no saldo; o pagamento da fatura, sim.
 *  - Pode gastar (PD) no início do dia d:
 *      pela meta  A = renda prevista do mês − meta de economia − gastos do mês antes de d
 *      pelo caixa B = disponível no fim de d−1 + renda ainda por entrar − faturas que vencem
 *                     de d até o fim do mês (como conhecidas no início de d) − saldo mínimo
 *      PD = max(0, min(A, B)) ÷ dias que faltam (incluindo d)
 *    Limite do cartão nunca entra como dinheiro.
 *  - Economia real do mês = receitas − gastos; percentual = economia ÷ receitas.
 *    Dinheiro que só não foi gasto ainda (PD não usado) não é economia até o mês fechar.
 */
import { Money } from './money.ts';
import { addDays, addMonths, competenceOf, daysInMonth, type Competence, type LocalDate } from './dates.ts';
import { shiftMonth } from './cards.ts';
import type { FinancialLedger } from './ledger.ts';
import type { JournalEntry, UUID } from './types.ts';

export interface PlanSettings {
  /** Renda que você espera receber no mês. Se omitida, usa a do mês anterior (ou a já recebida). */
  expectedIncome?: Money;
  /** Quanto quer economizar por mês (receitas − gastos). */
  savingsGoal: Money;
  /** Saldo que quer manter sempre nas contas disponíveis. */
  minBalance: Money;
  /**
   * Reserva planejada para metas no mês (ex.: InvestmentBook.reserve): `plan` total do mês e
   * `pending`, o que ainda falta guardar antes do dia `before`. Não é gasto; só reduz o limite.
   */
  reserve?: (month: Competence, before: LocalDate) => { plan: Money; pending: Money };
}

export interface DayFlows {
  income: Money;
  expense: Money;
  /** Parte do gasto feita no cartão (já incluída em expense). */
  cardExpense: Money;
  /** Pagamentos de fatura no dia: saem do saldo, mas não são gasto novo. */
  invoicePayments: Money;
}

export interface DayRow extends DayFlows {
  date: LocalDate;
  kind: 'past' | 'today' | 'future';
  /** Limite do dia (pode gastar). */
  limit: Money;
  /** limite − gasto: positivo = economizou em relação ao limite; negativo = passou. Só para dias passados e hoje. */
  diff?: Money;
  /** Economia real acumulada do mês até o dia, em % da renda (null sem receita). */
  savingsRate: number | null;
  /** Saldo disponível no fim do dia (real até hoje; depois, se gastar exatamente o limite). */
  balance: Money;
  basis: 'goal' | 'cash';
}

const ZERO = () => Money.zero();
const lastDay = (m: Competence) => daysInMonth(m).at(-1)!;

function percent(part: Money, whole: Money): number | null {
  if (!whole.isPositive()) return null;
  return Math.round(Number((part.cents * 10000n) / whole.cents)) / 100;
}

/** Divide sem arredondar para cima: nunca promete um centavo a mais do que há. */
function perDay(total: Money, days: number): Money {
  if (days <= 0 || !total.isPositive()) return ZERO();
  return Money.fromCents(total.cents / BigInt(days));
}

export class Planner {
  private readonly incomeId: UUID;
  private readonly expenseId: UUID;
  private readonly byDay = new Map<LocalDate, JournalEntry[]>();
  /** Parcelas de cartão e créditos (estornos) agendados por dia, com a categoria. */
  private readonly cardByDay = new Map<LocalDate, { amount: Money; categoryId?: UUID }[]>();

  constructor(private readonly L: FinancialLedger, private readonly settings: PlanSettings) {
    const sys = L.listLedgers();
    this.incomeId = sys.find((l) => l.system === 'income')!.id;
    this.expenseId = sys.find((l) => l.system === 'expense')!.id;
    for (const e of L.listEntries()) {
      const list = this.byDay.get(e.operationDate) ?? [];
      list.push(e);
      this.byDay.set(e.operationDate, list);
    }
    const push = (d: LocalDate, amount: Money, categoryId?: UUID) => {
      const l = this.cardByDay.get(d) ?? [];
      l.push({ amount, categoryId });
      this.cardByDay.set(d, l);
    };
    for (const p of L.listPlans()) {
      for (const i of p.items) if (!i.removed) push(addMonths(p.purchaseDate, i.number - 1), i.amount, p.categoryIds[0]);
    }
    for (const c of L.listInvoiceCredits()) {
      const plan = L.listPlans().find((p) => p.id === c.entryId || L.listEntries().some((e) => e.id === c.entryId && e.reversesEntryId === p.id));
      push(c.date, c.amount, plan?.categoryIds[0]);
    }
  }

  /** Gasto por categoria (pai e filhas, sem dupla contagem) num intervalo, com a regra de parcelas. */
  spendingByCategory(from: LocalDate, to: LocalDate): Map<UUID, { own: Money; total: Money }> {
    const cats = this.L.listCategories();
    const out = new Map<UUID, { own: Money; total: Money }>();
    const add = (catId: UUID | undefined, amount: Money) => {
      if (!catId) return;
      const c = cats.find((x) => x.id === catId);
      if (!c) return;
      const me = out.get(c.id) ?? { own: ZERO(), total: ZERO() };
      me.own = me.own.add(amount); me.total = me.total.add(amount);
      out.set(c.id, me);
      if (c.parentId) {
        const pa = out.get(c.parentId) ?? { own: ZERO(), total: ZERO() };
        pa.total = pa.total.add(amount);
        out.set(c.parentId, pa);
      }
    };
    for (let d = from; d <= to; d = addDays(d, 1)) {
      for (const e of this.byDay.get(d) ?? []) {
        if (this.isCard(e)) continue;
        for (const l of e.lines) if (l.ledgerAccountId === this.expenseId) add(l.categoryId, l.amount);
      }
      for (const x of this.cardByDay.get(d) ?? []) add(x.categoryId, x.amount);
    }
    return out;
  }

  /** Parcelas agendadas em [from, to] de compras conhecidas antes de `knownBefore`. */
  private scheduledKnown(from: LocalDate, to: LocalDate, knownBefore: LocalDate): Money {
    let t = ZERO();
    for (const p of this.L.listPlans()) {
      if (p.visibleFrom >= knownBefore) continue;
      for (const i of p.items) {
        const day = addMonths(p.purchaseDate, i.number - 1);
        if (day < from || day > to) continue;
        if (i.removed && (i.removedOn ?? '') < knownBefore) continue;
        t = t.add(i.amount);
      }
    }
    return t;
  }

  /** Parcelas de cartão agendadas num intervalo (já compradas, ainda por "acontecer" no consumo). */
  scheduledCard(from: LocalDate, to: LocalDate): Money {
    let t = ZERO();
    for (let d = from; d <= to; d = addDays(d, 1)) for (const x of this.cardByDay.get(d) ?? []) t = t.add(x.amount);
    return t;
  }

  private isCard(e: JournalEntry): boolean {
    return this.L.isCardPurchase(e.id) || (!!e.reversesEntryId && this.L.isCardPurchase(e.reversesEntryId));
  }

  flows(d: LocalDate): DayFlows {
    let inc = 0n, exp = 0n, card = 0n, pay = 0n;
    for (const e of this.byDay.get(d) ?? []) {
      const isCard = this.isCard(e);
      for (const l of e.lines) {
        if (l.ledgerAccountId === this.incomeId) inc -= l.amount.cents;
        if (l.ledgerAccountId === this.expenseId && !isCard) exp += l.amount.cents;
      }
      const t = this.L.eventTypeOf(e.id);
      if (t === 'card_payment') pay += entryDebit(e);
      if (e.reversesEntryId && this.L.eventTypeOf(e.reversesEntryId) === 'card_payment') pay -= entryDebit(e);
    }
    for (const x of this.cardByDay.get(d) ?? []) card += x.amount.cents;
    exp += card;
    return { income: Money.fromCents(inc), expense: Money.fromCents(exp), cardExpense: Money.fromCents(card), invoicePayments: Money.fromCents(pay) };
  }

  /** Soma de receitas e gastos de um intervalo [from, to]. */
  totals(from: LocalDate, to: LocalDate): { income: Money; expense: Money } {
    let income = ZERO(), expense = ZERO();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const f = this.flows(d);
      income = income.add(f.income);
      expense = expense.add(f.expense);
    }
    return { income, expense };
  }

  /** Renda prevista do mês: a configurada; senão a do mês anterior; senão a já recebida. */
  expectedIncome(month: Competence, receivedSoFar: Money): Money {
    if (this.settings.expectedIncome) return this.settings.expectedIncome;
    const prev = shiftMonth(month, -1);
    const prevIncome = this.totals(`${prev}-01` as LocalDate, lastDay(prev)).income;
    return prevIncome.compare(receivedSoFar) > 0 ? prevIncome : receivedSoFar;
  }

  private available(d: LocalDate): Money {
    return this.L.consolidatedBalance(d, { onlyAvailable: true });
  }

  private obligations(from: LocalDate, to: LocalDate, knownBefore: LocalDate): Money {
    const avail = new Set(this.L.listAccounts().filter((a) => a.includeInConsolidated && a.countsAsAvailable).map((a) => a.id));
    return this.L.plannedCashFlows(from, knownBefore)
      .filter((f) => avail.has(f.accountId) && f.date >= from && f.date <= to)
      .reduce((t, f) => t.add(f.amount.neg()), ZERO());
  }

  /** Limite do dia `d`, como seria calculado no início dele. */
  limitFor(d: LocalDate): { limit: Money; free: Money; byGoal: Money; byCash: Money; basis: 'goal' | 'cash'; daysLeft: number } {
    const month = competenceOf(d);
    const first = `${month}-01` as LocalDate, end = lastDay(month);
    const before = d > first ? this.totals(first, addDays(d, -1)) : { income: ZERO(), expense: ZERO() };
    const expected = this.expectedIncome(month, before.income);
    const toCome = expected.compare(before.income) > 0 ? expected.sub(before.income) : ZERO();
    // Sem meta e sem renda configurada, vale só o limite pelo caixa (quem vive de reservas não fica travado em zero).
    const res = this.settings.reserve?.(month, d);
    // A reserva planejada para metas é parte da economia do mês: a meta de economia vale o maior dos dois.
    const target = res && res.plan.compare(this.settings.savingsGoal) > 0 ? res.plan : this.settings.savingsGoal;
    // Sem meta de economia e sem renda configurada, vale só o limite pelo caixa (que já desconta a reserva pendente).
    const useGoal = this.settings.savingsGoal.isPositive() || this.settings.expectedIncome !== undefined;
    // Parcelas de cartão que caem até o fim do mês já estão gastas: saem do que sobra pela meta.
    const committed = this.scheduledKnown(d, end, d);
    const byGoal = useGoal ? expected.sub(target).sub(before.expense).sub(committed) : Money.fromCents(10n ** 15n);
    const earmarked = this.L.listAccounts().filter((a) => a.includeInConsolidated && a.countsAsAvailable)
      .reduce((t, a) => t.add(this.L.allocatedIn(a.id, addDays(d, -1))), ZERO());
    // O que falta guardar este mês para as metas não está livre para gastar.
    const byCash = this.available(addDays(d, -1)).add(toCome).sub(this.obligations(d, end, d)).sub(this.settings.minBalance).sub(earmarked).sub(res?.pending ?? ZERO());
    const basis = byGoal.compare(byCash) < 0 ? 'goal' : 'cash';
    const bind = basis === 'goal' ? byGoal : byCash;
    const free = bind.isPositive() ? bind : ZERO();
    const daysLeft = Number(end.slice(8)) - Number(d.slice(8)) + 1;
    return { limit: perDay(free, daysLeft), free, byGoal, byCash, basis, daysLeft };
  }

  /**
   * Linhas do mês, uma por dia.
   * Dias passados e hoje: valores reais. Dias futuros: limite de hoje e saldo previsto
   * se você gastar exatamente o limite e pagar as faturas no vencimento.
   */
  month(month: Competence, today: LocalDate): DayRow[] {
    const rows: DayRow[] = [];
    let accIncome = ZERO(), accExpense = ZERO();
    const tomorrow = addDays(today, 1);
    const nowLimit = this.limitFor(today);
    let projected = this.available(today);
    let lastProjected = today;
    for (const d of daysInMonth(month)) {
      if (d > today) {
        const lim = competenceOf(d) === competenceOf(today) ? nowLimit.limit : this.limitFor(d).limit;
        projected = projected.sub(this.obligations(addDays(lastProjected, 1), d, tomorrow)).sub(lim);
        lastProjected = d;
        rows.push({ date: d, kind: 'future', income: ZERO(), expense: ZERO(), cardExpense: ZERO(), invoicePayments: ZERO(), limit: lim, savingsRate: null, balance: projected, basis: nowLimit.basis });
        continue;
      }
      const f = this.flows(d);
      accIncome = accIncome.add(f.income);
      accExpense = accExpense.add(f.expense);
      const lf = this.limitFor(d);
      rows.push({
        date: d, kind: d === today ? 'today' : 'past', ...f, limit: lf.limit, diff: lf.limit.sub(f.expense),
        savingsRate: percent(accIncome.sub(accExpense), accIncome),
        balance: this.available(d), basis: lf.basis,
      });
    }
    return rows;
  }

  /** Resumo do mês: receitas, gastos, economia real e progresso da meta. */
  summary(month: Competence, today: LocalDate) {
    const first = `${month}-01` as LocalDate, end = lastDay(month);
    const upTo = today < end ? today : end;
    const t = upTo >= first ? this.totals(first, upTo) : { income: ZERO(), expense: ZERO() };
    const saved = t.income.sub(t.expense);
    const goal = this.settings.savingsGoal;
    const res = this.settings.reserve?.(month, addDays(upTo, 1));
    return {
      reserve: res ? { plan: res.plan, pending: res.pending, done: res.plan.sub(res.pending) } : null,
      income: t.income,
      expense: t.expense,
      saved,
      rate: percent(saved, t.income),
      goal,
      goalProgress: goal.isPositive() ? Math.max(0, Math.min(100, percent(saved, goal) ?? 0)) : null,
      expectedIncome: this.expectedIncome(month, t.income),
    };
  }

  /**
   * Simulador com base no próprio mês: ritmo atual, cortes e acúmulo em 3, 6 e 12 meses.
   * O ritmo é a média diária de gastos dos dias já vividos no mês.
   */
  simulate(month: Competence, today: LocalDate, opts: { cutPercent?: number; perDaySaving?: Money; cutCategoryId?: UUID } = {}) {
    const first = `${month}-01` as LocalDate, end = lastDay(month);
    const upTo = today < end ? today : end;
    const elapsed = Number(upTo.slice(8));
    const total = Number(end.slice(8));
    const s = this.summary(month, today);
    const daily = perDay(s.expense, elapsed);
    const scheduled = upTo < end ? this.scheduledCard(addDays(upTo, 1), end) : ZERO();
    const projectedExpense = s.expense.add(scheduled).add(Money.fromCents(daily.cents * BigInt(total - elapsed)));
    const projectedSaving = s.expectedIncome.sub(projectedExpense);
    const pct = opts.cutPercent ?? 0;
    const cutSaving = Money.fromCents((projectedExpense.cents * BigInt(Math.round(pct * 100))) / 10000n);
    const per = opts.perDaySaving ?? ZERO();
    const catAvg = opts.cutCategoryId ? this.categoryMonthlyAverage(opts.cutCategoryId, month) : ZERO();
    const times = (m: Money, n: number) => Money.fromCents(m.cents * BigInt(n));
    return {
      dailyAverage: daily,
      projectedExpense,
      projectedSaving,
      projectedRate: percent(projectedSaving, s.expectedIncome),
      /** Saldo disponível previsto no fim do mês mantendo o ritmo (faturas do mês pagas). */
      projectedEndBalance: upTo < end
        ? this.available(upTo).add(s.expectedIncome.compare(s.income) > 0 ? s.expectedIncome.sub(s.income) : ZERO())
            .sub(this.obligations(addDays(upTo, 1), end, addDays(upTo, 1))).sub(Money.fromCents(daily.cents * BigInt(total - elapsed)))
        : this.available(end),
      cutSaving,
      perDay: { d30: times(per, 30), d90: times(per, 90), d180: times(per, 180), d365: times(per, 365) },
      categoryMonthly: catAvg,
      accumulate: [3, 6, 12].map((n) => ({ months: n, atPace: times(projectedSaving.isPositive() ? projectedSaving : ZERO(), n), withCut: times(projectedSaving.add(cutSaving).isPositive() ? projectedSaving.add(cutSaving) : ZERO(), n) })),
    };
  }

  /** Média mensal de gasto numa categoria (com subcategorias) nos 3 meses anteriores; sem histórico, o mês atual. */
  categoryMonthlyAverage(categoryId: UUID, month: Competence): Money {
    const vals: Money[] = [];
    for (let i = 1; i <= 3; i++) {
      const m = shiftMonth(month, -i);
      const v = this.spendingByCategory(`${m}-01` as LocalDate, lastDay(m)).get(categoryId)?.total;
      if (v && v.isPositive()) vals.push(v);
    }
    if (!vals.length) return this.spendingByCategory(`${month}-01` as LocalDate, lastDay(month)).get(categoryId)?.total ?? ZERO();
    return Money.fromCents(Money.sum(vals).cents / BigInt(vals.length));
  }

  /**
   * Análises automáticas, comparando o mês até hoje com o mesmo período do mês anterior.
   * Cada item traz o número que o sustenta.
   */
  insights(month: Competence, today: LocalDate): { tone: 'good' | 'warn' | 'info'; text: string }[] {
    const out: { tone: 'good' | 'warn' | 'info'; text: string }[] = [];
    const first = `${month}-01` as LocalDate, end = lastDay(month);
    const upTo = today < end ? today : end;
    if (upTo < first) return out;
    const day = Number(upTo.slice(8));
    const prev = shiftMonth(month, -1);
    const prevEnd = lastDay(prev);
    const prevUpTo = (`${prev}-${String(Math.min(day, Number(prevEnd.slice(8)))).padStart(2, '0')}`) as LocalDate;
    const cur = this.totals(first, upTo), old = this.totals(`${prev}-01` as LocalDate, prevUpTo);
    const fmt = (m: Money) => m.format();
    if (old.expense.isPositive()) {
      const ch = Number(((cur.expense.cents - old.expense.cents) * 1000n) / old.expense.cents) / 10;
      if (Math.abs(ch) >= 5) out.push({ tone: ch > 0 ? 'warn' : 'good', text: `Seus gastos até o dia ${day} estão ${Math.abs(ch).toFixed(0)}% ${ch > 0 ? 'maiores' : 'menores'} que no mesmo período do mês passado (${fmt(cur.expense)} contra ${fmt(old.expense)}).` });
    }
    // Categoria que mais cresceu (mesmo período), só categorias principais
    const byCat = (from: LocalDate, to: LocalDate) => {
      const m = new Map<UUID, bigint>();
      const tops = new Set(this.L.listCategories().filter((c) => !c.parentId).map((c) => c.id));
      for (const [id, v] of this.spendingByCategory(from, to)) if (tops.has(id)) m.set(id, v.total.cents);
      return m;
    };
    const cm = byCat(first, upTo), pm = byCat(`${prev}-01` as LocalDate, prevUpTo);
    let best: { id: UUID; delta: bigint } | undefined;
    for (const [id, v] of cm) { const d = v - (pm.get(id) ?? 0n); if (d > 0n && (!best || d > best.delta)) best = { id, delta: d }; }
    if (best && best.delta >= 1000n) {
      const name = this.L.listCategories().find((c) => c.id === best!.id)!.name;
      out.push({ tone: 'warn', text: `Você gastou ${fmt(Money.fromCents(best.delta))} a mais com ${name.toLowerCase()} do que no mesmo período do mês passado.` });
    }
    const curSaved = cur.income.sub(cur.expense), oldSaved = old.income.sub(old.expense);
    if (!curSaved.equals(oldSaved) && (cur.income.isPositive() || old.income.isPositive())) {
      const d = curSaved.sub(oldSaved);
      out.push({ tone: d.isPositive() ? 'good' : 'warn', text: d.isPositive() ? `Até agora você economizou ${fmt(d)} a mais que no mesmo período do mês passado.` : `Até agora você economizou ${fmt(d.neg())} a menos que no mesmo período do mês passado.` });
    }
    const sim = this.simulate(month, today);
    if (upTo < end) {
      out.push({ tone: sim.projectedSaving.isNegative() ? 'warn' : 'info', text: `No ritmo atual (${fmt(sim.dailyAverage)} por dia), você termina o mês ${sim.projectedSaving.isNegative() ? `gastando ${fmt(sim.projectedSaving.neg())} além da renda` : `economizando ${fmt(sim.projectedSaving)}`}${sim.projectedRate !== null ? ` (${sim.projectedRate.toFixed(0)}% da renda)` : ''}.` });
    }
    const rows = this.month(month, today).filter((r) => r.kind !== 'future');
    const over = rows.filter((r) => r.diff && r.diff.isNegative());
    if (over.length) out.push({ tone: 'warn', text: `Em ${over.length} de ${rows.length} dias você passou do limite diário.` });
    out.push({ tone: 'info', text: `Gastando R$ 10,00 a menos por dia, você junta R$ 300,00 em 30 dias e R$ 3.650,00 em um ano.` });
    return out;
  }
}

function entryDebit(e: JournalEntry): bigint {
  return e.lines.filter((l) => l.amount.isPositive()).reduce((t, l) => t + l.amount.cents, 0n);
}
