/**
 * Carteira de investimentos (CDB % do CDI) integrada à contabilidade, às metas e ao planejamento.
 *
 * Como o dinheiro anda (sem contar nada duas vezes):
 * - Aplicação/aporte: TRANSFERÊNCIA da conta para a conta do investimento. Não é gasto.
 * - Rendimento: valorização calculada todo dia a partir do CDI publicado. Aumenta o patrimônio
 *   investido, mas NÃO entra na conta bancária nem vira receita antes do resgate.
 * - Resgate: o principal volta como transferência; o rendimento bruto vira receita e o IR/IOF
 *   retido, despesa, na data do resgate.
 * - Meta: soma o dinheiro separado na conta + o valor líquido dos CDBs vinculados. Ao aplicar
 *   dinheiro que estava separado para a meta, a separação na conta diminui na mesma medida.
 */
import { Money } from './money.ts';
import { addDays, addMonths, competenceOf, type Competence, type LocalDate } from './dates.ts';
import { DomainError } from './engine.ts';
import { uuidv7 } from './ids.ts';
import type { FinancialLedger } from './ledger.ts';
import { CdiSeries, previousBusinessDay } from './cdi.ts';
import { CdbCalculator, HORIZONS, pctE2, projectCdb, type CdbLot, type CdbPosition, type CdbRedemption, type CdbValuation, type Liquidity } from './invest.ts';
import { decode, encode } from './snapshot.ts';
import type { UUID } from './types.ts';

export interface Investment {
  id: UUID;
  kind: 'cdb';
  name: string;
  institution?: string;
  pct: string;
  liquidity: Liquidity;
  maturity?: LocalDate;
  /** Conta (tipo investimento) que guarda o principal na contabilidade. */
  accountId: UUID;
  goalId?: UUID;
  createdOn: LocalDate;
  archived: boolean;
}

export interface InvestmentLot extends CdbLot {
  investmentId: UUID;
  entryId: UUID;
  fromAccountId?: UUID;
  /** Quanto saiu da separação da meta na conta de origem (para desfazer). */
  earmarkMoved?: Money;
}

export interface InvestmentRedemption extends CdbRedemption {
  investmentId: UUID;
  entryId: UUID;
  toAccountId: UUID;
  /** Quanto do líquido ficou separado para a meta na conta de destino. */
  keptInGoal?: Money;
}

const lastDay = (m: Competence) => addDays(addMonths(`${m}-01` as LocalDate, 1), -1);
const MANAGER = 'investment';

export class InvestmentBook {
  private readonly items = new Map<UUID, Investment>();
  private readonly lots: InvestmentLot[] = [];
  private readonly redemptionsList: InvestmentRedemption[] = [];
  /** Categorias usadas no resgate (criadas quando faltam). */
  private cats: { income?: UUID; tax?: UUID } = {};
  private seriesRef: CdiSeries;
  private calcRef?: CdbCalculator;
  private seq = 0;

  constructor(readonly L: FinancialLedger, series: CdiSeries = CdiSeries.empty()) {
    this.seriesRef = series;
  }

  get series(): CdiSeries {
    return this.seriesRef;
  }

  setSeries(s: CdiSeries): void {
    this.seriesRef = s;
    this.calcRef = undefined;
  }

  get calc(): CdbCalculator {
    return (this.calcRef ??= new CdbCalculator(this.seriesRef, this.L.currency));
  }

  private key(k?: string) {
    return k ?? `inv-${uuidv7()}-${++this.seq}`;
  }

  // ---------- Cadastro ----------

  create(input: {
    name: string; institution?: string; pct: string; liquidity: Liquidity; maturity?: LocalDate; goalId?: UUID;
    date: LocalDate; amount: Money; fromAccountId?: UUID | null;
  }, idempotencyKey?: string): Investment {
    const name = input.name.trim();
    if (!name) throw new DomainError('NAME_REQUIRED', 'Dê um nome ao investimento');
    pctE2(input.pct);
    if (input.liquidity === 'maturity' && !input.maturity) throw new DomainError('CDB_MATURITY', 'Informe a data de vencimento');
    if (input.maturity && input.maturity <= input.date) throw new DomainError('CDB_MATURITY', 'O vencimento precisa ser depois da aplicação');
    if (input.goalId) this.requireGoal(input.goalId);
    this.checkHistory(input.date);
    const acc = this.L.openAccount({ name, type: 'investment', institution: input.institution?.trim() || undefined, countsAsAvailable: false });
    const inv: Investment = {
      id: uuidv7(), kind: 'cdb', name, institution: input.institution?.trim() || undefined,
      pct: input.pct.trim().replace(',', '.'), liquidity: input.liquidity, maturity: input.maturity,
      accountId: acc.id, goalId: input.goalId, createdOn: input.date, archived: false,
    };
    this.items.set(inv.id, inv);
    try {
      this.contribute(inv.id, { amount: input.amount, date: input.date, fromAccountId: input.fromAccountId ?? null }, idempotencyKey);
    } catch (e) {
      this.items.delete(inv.id);
      this.L.deactivateAccount(acc.id);
      throw e;
    }
    return { ...inv };
  }

  /** Aporte. Sem conta de origem, só na criação ("já estava aplicado"). */
  contribute(id: UUID, input: { amount: Money; date: LocalDate; fromAccountId?: UUID | null }, idempotencyKey?: string): InvestmentLot {
    const inv = this.require(id);
    if (inv.archived) throw new DomainError('INVESTMENT_ARCHIVED', 'Investimento encerrado');
    if (!input.amount.isPositive()) throw new DomainError('NON_POSITIVE', 'Informe um valor maior que zero');
    if (inv.maturity && input.date >= inv.maturity) throw new DomainError('CDB_MATURITY', 'Aporte depois do vencimento');
    if (input.date < inv.createdOn) throw new DomainError('CDB_DATE', 'Aporte antes da primeira aplicação');
    const last = this.redemptionsList.filter((r) => r.investmentId === id).reduce<LocalDate | undefined>((a, r) => (!a || r.date > a ? r.date : a), undefined);
    if (last && input.date < last) throw new DomainError('CDB_DATE', 'Há resgate depois dessa data; registre o aporte com data posterior');
    this.checkHistory(input.date);
    let entryId: UUID;
    if (input.fromAccountId) {
      const r = this.L.execute({ type: 'transfer', fromAccountId: input.fromAccountId, toAccountId: inv.accountId, amount: input.amount, date: input.date, description: `Aplicação em ${inv.name}` }, { idempotencyKey: this.key(idempotencyKey) });
      entryId = r.entries[0].id;
    } else {
      if (this.lots.some((l) => l.investmentId === id)) throw new DomainError('CDB_SOURCE', 'Informe de qual conta saiu o dinheiro do aporte');
      const r = this.L.execute({ type: 'investment_opening', accountId: inv.accountId, amount: input.amount, date: input.date, description: `${inv.name} (já aplicado)` }, { idempotencyKey: this.key(idempotencyKey) });
      entryId = r.entries[0].id;
    }
    this.L.manage(entryId, MANAGER);
    const lot: InvestmentLot = { id: uuidv7(), investmentId: id, date: input.date, principal: input.amount, entryId, fromAccountId: input.fromAccountId ?? undefined };
    // Dinheiro que estava separado para a meta nesta conta agora está no CDB: tira da separação.
    const g = inv.goalId ? this.L.listGoals().find((x) => x.id === inv.goalId) : undefined;
    if (g && input.fromAccountId && g.accountId === input.fromAccountId) {
      const saved = this.L.goalSaved(g.id);
      const w = saved.compare(input.amount) < 0 ? saved : input.amount;
      if (w.isPositive()) {
        this.L.moveGoal(g.id, w.neg(), input.date, `Aplicado em ${inv.name}`);
        lot.earmarkMoved = w;
      }
    }
    this.lots.push(lot);
    return { ...lot };
  }

  /** Desfaz um aporte (sem resgates depois dele). */
  removeContribution(lotId: UUID): void {
    const lot = this.lots.find((l) => l.id === lotId);
    if (!lot) throw new DomainError('LOT_NOT_FOUND', 'Aporte não encontrado');
    if (this.redemptionsList.some((r) => r.investmentId === lot.investmentId && r.date >= lot.date)) {
      throw new DomainError('CDB_HAS_REDEMPTION', 'Desfaça os resgates feitos depois deste aporte primeiro');
    }
    this.L.execute({ type: 'void', entryId: lot.entryId, reason: 'aporte desfeito' }, { idempotencyKey: this.key(), managedBy: MANAGER });
    const inv = this.require(lot.investmentId);
    if (lot.earmarkMoved && inv.goalId && this.L.listGoals().some((g) => g.id === inv.goalId)) {
      this.L.moveGoal(inv.goalId, lot.earmarkMoved, lot.date, `Aporte desfeito em ${inv.name}`);
    }
    this.lots.splice(this.lots.indexOf(lot), 1);
    if (!this.lots.some((l) => l.investmentId === inv.id)) {
      this.items.delete(inv.id);
      this.L.deactivateAccount(inv.accountId);
    }
  }

  /** Exclui o investimento inteiro (sem resgates): desfaz todos os aportes. */
  delete(id: UUID): void {
    const inv = this.require(id);
    if (this.redemptionsList.some((r) => r.investmentId === id)) throw new DomainError('CDB_HAS_REDEMPTION', 'Investimento com resgates não se exclui; encerre-o');
    for (const l of this.lots.filter((x) => x.investmentId === id).sort((a, b) => (a.date < b.date ? 1 : -1))) {
      if (this.items.has(inv.id)) this.removeContribution(l.id);
    }
  }

  update(id: UUID, patch: { name?: string; institution?: string; goalId?: UUID | null; pct?: string; liquidity?: Liquidity; maturity?: LocalDate | null }): Investment {
    const inv = this.require(id);
    const next = { ...inv };
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new DomainError('NAME_REQUIRED', 'Dê um nome ao investimento');
      next.name = patch.name.trim();
    }
    if (patch.institution !== undefined) next.institution = patch.institution.trim() || undefined;
    if (patch.goalId !== undefined) {
      if (patch.goalId) this.requireGoal(patch.goalId);
      next.goalId = patch.goalId ?? undefined;
    }
    const terms = patch.pct !== undefined || patch.liquidity !== undefined || patch.maturity !== undefined;
    if (terms) {
      if (this.redemptionsList.some((r) => r.investmentId === id)) {
        throw new DomainError('CDB_TERMS', 'Condições não mudam depois de um resgate (os impostos já foram calculados)');
      }
      if (patch.pct !== undefined) {
        pctE2(patch.pct);
        next.pct = patch.pct.trim().replace(',', '.');
      }
      if (patch.liquidity !== undefined) next.liquidity = patch.liquidity;
      if (patch.maturity !== undefined) next.maturity = patch.maturity ?? undefined;
      if (next.liquidity === 'maturity' && !next.maturity) throw new DomainError('CDB_MATURITY', 'Informe a data de vencimento');
      const firstLot = this.lots.filter((l) => l.investmentId === id).reduce<LocalDate | undefined>((a, l) => (!a || l.date < a ? l.date : a), undefined);
      const lastLot = this.lots.filter((l) => l.investmentId === id).reduce<LocalDate | undefined>((a, l) => (!a || l.date > a ? l.date : a), undefined);
      if (next.maturity && ((firstLot && next.maturity <= firstLot) || (lastLot && next.maturity <= lastLot))) {
        throw new DomainError('CDB_MATURITY', 'O vencimento precisa ser depois dos aportes');
      }
    }
    Object.assign(inv, next);
    if (!next.goalId) delete inv.goalId;
    if (!next.maturity) delete inv.maturity;
    if (!next.institution) delete inv.institution;
    return { ...inv };
  }

  // ---------- Resgate ----------

  previewRedemption(id: UUID, date: LocalDate, gross: Money | 'all') {
    const inv = this.require(id);
    this.checkCalculable(date);
    return this.calc.redemption(this.position(inv), date, gross);
  }

  redeem(id: UUID, input: { date: LocalDate; gross: Money | 'all'; toAccountId: UUID; keepInGoal?: boolean }, idempotencyKey?: string): InvestmentRedemption {
    const inv = this.require(id);
    this.checkCalculable(input.date);
    const calc = this.calc.redemption(this.position(inv), input.date, input.gross);
    const { income, tax } = this.ensureCategories();
    const r = this.L.execute({
      type: 'investment_redemption', investmentAccountId: inv.accountId, toAccountId: input.toAccountId, date: input.date,
      principal: calc.principal, grossYield: calc.yield, taxes: calc.iof.add(calc.ir),
      incomeCategoryId: income, taxCategoryId: tax, description: `Resgate de ${inv.name}`,
    }, { idempotencyKey: this.key(idempotencyKey) });
    const entryId = r.entries[0].id;
    this.L.manage(entryId, MANAGER);
    const rec: InvestmentRedemption = { ...calc, id: uuidv7(), investmentId: id, entryId, toAccountId: input.toAccountId };
    const g = inv.goalId ? this.L.listGoals().find((x) => x.id === inv.goalId) : undefined;
    if (input.keepInGoal && g && g.accountId === input.toAccountId) {
      this.L.moveGoal(g.id, calc.net, input.date, `Resgate de ${inv.name}`);
      rec.keptInGoal = calc.net;
    }
    this.redemptionsList.push(rec);
    return rec;
  }

  /** Desfaz o último resgate do investimento. */
  undoRedemption(redemptionId: UUID): void {
    const rec = this.redemptionsList.find((r) => r.id === redemptionId);
    if (!rec) throw new DomainError('REDEMPTION_NOT_FOUND', 'Resgate não encontrado');
    const later = this.redemptionsList.filter((r) => r.investmentId === rec.investmentId && r !== rec && r.date >= rec.date && this.redemptionsList.indexOf(r) > this.redemptionsList.indexOf(rec));
    if (later.length) throw new DomainError('CDB_REDEEM_ORDER', 'Desfaça primeiro o resgate mais recente');
    const inv = this.require(rec.investmentId);
    if (rec.keptInGoal && inv.goalId && this.L.listGoals().some((g) => g.id === inv.goalId)) {
      const saved = this.L.goalSaved(inv.goalId);
      const w = saved.compare(rec.keptInGoal) < 0 ? saved : rec.keptInGoal;
      if (w.isPositive()) this.L.moveGoal(inv.goalId, w.neg(), rec.date, `Resgate desfeito de ${inv.name}`);
    }
    this.L.execute({ type: 'void', entryId: rec.entryId, reason: 'resgate desfeito' }, { idempotencyKey: this.key(), managedBy: MANAGER });
    this.redemptionsList.splice(this.redemptionsList.indexOf(rec), 1);
    if (inv.archived) inv.archived = false;
  }

  /** Encerra (some das listas) um investimento já totalmente resgatado. */
  archive(id: UUID, today: LocalDate): void {
    const inv = this.require(id);
    if (!this.L.balance(inv.accountId).isZero() || this.calc.value(this.position(inv), today).gross.isPositive()) {
      throw new DomainError('CDB_NOT_EMPTY', 'Resgate todo o valor antes de encerrar');
    }
    inv.archived = true;
  }

  private ensureCategories(): { income: UUID; tax: UUID } {
    const cats = this.L.listCategories();
    const ok = (id: UUID | undefined, kind: 'income' | 'expense') => !!id && cats.some((c) => c.id === id && !c.archived && c.kind === kind);
    const find = (name: string, kind: 'income' | 'expense') => cats.find((c) => !c.archived && c.kind === kind && !c.parentId && c.name.toLocaleLowerCase('pt-BR') === name.toLocaleLowerCase('pt-BR'))?.id;
    if (!ok(this.cats.income, 'income')) this.cats.income = find('Rendimentos de investimentos', 'income') ?? this.L.createCategory({ name: 'Rendimentos de investimentos', kind: 'income', color: '#0d8fa6' }, 'system').id;
    if (!ok(this.cats.tax, 'expense')) this.cats.tax = find('Impostos sobre investimentos', 'expense') ?? this.L.createCategory({ name: 'Impostos sobre investimentos', kind: 'expense', color: '#7c7590' }, 'system').id;
    return { income: this.cats.income!, tax: this.cats.tax! };
  }

  // ---------- Consultas ----------

  list(includeArchived = false): Investment[] {
    return [...this.items.values()].filter((i) => includeArchived || !i.archived).map((i) => ({ ...i }));
  }

  get(id: UUID): Investment {
    return { ...this.require(id) };
  }

  lotsOf(id: UUID): InvestmentLot[] {
    return this.lots.filter((l) => l.investmentId === id).sort((a, b) => (a.date < b.date ? -1 : 1)).map((l) => ({ ...l }));
  }

  redemptionsOf(id: UUID): InvestmentRedemption[] {
    return this.redemptionsList.filter((r) => r.investmentId === id).map((r) => ({ ...r }));
  }

  isInvestmentEntry(entryId: UUID): boolean {
    return this.L.managedBy(entryId) === MANAGER;
  }

  position(inv: Investment): CdbPosition {
    return {
      pct: inv.pct, liquidity: inv.liquidity, maturity: inv.maturity,
      lots: this.lots.filter((l) => l.investmentId === inv.id),
      redemptions: this.redemptionsList.filter((r) => r.investmentId === inv.id),
    };
  }

  valuation(id: UUID, at: LocalDate): CdbValuation {
    return this.calc.value(this.position(this.require(id)), at);
  }

  /** Rendimento bruto de um período (de `from` exclusive a `to`), descontados aportes e somados resgates. */
  yieldBetween(ids: UUID[], from: LocalDate, to: LocalDate): Money {
    let total = Money.zero(this.L.currency);
    for (const id of ids) {
      const inv = this.require(id);
      const pos = this.position(inv);
      const a = this.calc.value(pos, from), b = this.calc.value(pos, to);
      const contrib = Money.sum(pos.lots.filter((l) => l.date > from && l.date <= to).map((l) => l.principal), this.L.currency);
      const redeemed = Money.sum(pos.redemptions.filter((r) => r.date > from && r.date <= to).map((r) => r.gross), this.L.currency);
      total = total.add(b.gross.sub(a.gross).sub(contrib).add(redeemed));
    }
    return total;
  }

  /** Painel: patrimônio, rendimentos, do mês e do último dia com CDI. */
  dashboard(today: LocalDate) {
    const items = this.list();
    const vals = items.map((i) => ({ inv: i, v: this.valuation(i.id, addDays(today, 1)) }));
    const z = Money.zero(this.L.currency);
    const sum = (k: 'principal' | 'gross' | 'yield' | 'net' | 'iof' | 'ir') => vals.reduce((t, x) => t.add(x.v[k]), z);
    const ids = items.map((i) => i.id);
    const monthStart = addDays(`${competenceOf(today)}-01` as LocalDate, -1);
    const through = vals.reduce<LocalDate | undefined>((a, x) => (x.v.accruedThrough && (!a || x.v.accruedThrough > a) ? x.v.accruedThrough : a), undefined);
    const lastDayYield = through ? this.yieldBetween(ids, through, addDays(through, 1)) : z;
    const principal = sum('principal');
    const weighted = principal.isPositive()
      ? vals.reduce((t, x) => t + Number(pctE2(x.inv.pct)) * Number(x.v.principal.cents), 0) / Number(principal.cents) / 100
      : null;
    const realized = this.redemptionsList.reduce((t, r) => t.add(r.yield), z);
    return {
      count: items.length,
      principal, gross: sum('gross'), yield: sum('yield'), net: sum('net'), taxes: sum('iof').add(sum('ir')),
      monthYield: this.yieldBetween(ids, monthStart, addDays(today, 1)),
      lastDayYield, accruedThrough: through, weightedPct: weighted, realizedYield: realized,
      items: vals.map((x) => ({ ...x.inv, valuation: x.v })),
    };
  }

  /** Evolução: fim de cada mês desde a primeira aplicação, mais hoje. */
  history(ids: UUID[] | 'all', today: LocalDate, maxPoints = 36): { date: LocalDate; principal: Money; gross: Money }[] {
    const list = ids === 'all' ? this.list(true).map((i) => i.id) : ids;
    const first = this.lots.filter((l) => list.includes(l.investmentId)).reduce<LocalDate | undefined>((a, l) => (!a || l.date < a ? l.date : a), undefined);
    if (!first) return [];
    const dates: LocalDate[] = [first];
    for (let m = competenceOf(first); `${m}-01` <= today; m = competenceOf(addMonths(`${m}-01` as LocalDate, 1))) {
      const end = lastDay(m);
      if (end > first && end < today) dates.push(end);
    }
    dates.push(addDays(today, 1));
    const pick = dates.length > maxPoints ? dates.filter((_, i) => i === 0 || i === dates.length - 1 || i % Math.ceil(dates.length / maxPoints) === 0) : dates;
    const z = Money.zero(this.L.currency);
    return pick.map((d) => {
      let principal = z, gross = z;
      for (const id of list) {
        const v = this.calc.value(this.position(this.require(id)), d);
        principal = principal.add(v.principal);
        gross = gross.add(v.gross);
      }
      return { date: d > today ? today : d, principal, gross };
    });
  }

  /** Projeção de um investimento (ou de todos) com aporte mensal opcional. */
  projection(ids: UUID[] | 'all', today: LocalDate, opts: { monthly?: Money; monthlyInto?: UUID; aa?: string } = {}) {
    const list = ids === 'all' ? this.list().map((i) => i.id) : ids;
    if (!this.series.lastRate) throw new DomainError('CDI_EMPTY', 'Sem dados do CDI para projetar');
    const aa = opts.aa ?? this.series.lastRate;
    const into = opts.monthlyInto ?? list[0];
    const per = list.map((id) => {
      const inv = this.require(id);
      return projectCdb(this.series, this.position(inv), addDays(today, 1), { aa, monthly: id === into ? opts.monthly : undefined, currency: this.L.currency });
    });
    return HORIZONS.map((h, i) => {
      const z = Money.zero(this.L.currency);
      const pts = per.map((p) => p[i]);
      const s = (k: 'invested' | 'gross' | 'yield' | 'taxes' | 'netYield' | 'net') => pts.reduce((t, p) => t.add(p[k]), z);
      return { label: h.label, date: pts[0]?.date ?? today, invested: s('invested'), gross: s('gross'), yield: s('yield'), taxes: s('taxes'), netYield: s('netYield'), net: s('net'), cappedAtMaturity: pts.some((p) => p.cappedAtMaturity), aa };
    });
  }

  // ---------- Metas ----------

  linkedTo(goalId: UUID): Investment[] {
    return this.list().filter((i) => i.goalId === goalId);
  }

  /** Encerrar meta: devolve a separação (regra existente) e desvincula os CDBs. */
  archiveGoal(goalId: UUID, date: LocalDate): void {
    this.L.archiveGoal(goalId, date);
    for (const inv of this.items.values()) if (inv.goalId === goalId) delete inv.goalId;
  }

  goalProgress(goalId: UUID, today: LocalDate) {
    const st = this.L.goalStatus(goalId, today);
    const g = st.goal;
    const z = Money.zero(this.L.currency);
    const linked = this.linkedTo(goalId).map((i) => ({ inv: i, v: this.valuation(i.id, addDays(today, 1)) }));
    const invGross = linked.reduce((t, x) => t.add(x.v.gross), z);
    const invNet = linked.reduce((t, x) => t.add(x.v.net), z);
    const invPrincipal = linked.reduce((t, x) => t.add(x.v.principal), z);
    const earmarked = st.saved;
    const total = earmarked.add(invNet);
    const missing = g.target.sub(total);
    const pct = Math.min(100, Math.max(0, Number((total.cents * 10000n) / g.target.cents) / 100));
    const monthsLeft = st.monthsLeft;
    const monthlyNeeded = missing.isPositive() && monthsLeft ? Money.fromCents((missing.cents + BigInt(monthsLeft) - 1n) / BigInt(monthsLeft)) : z;
    const eta = this.goalEta(goalId, today, total, missing, linked.map((x) => x.inv));
    return {
      goal: g, earmarked, invested: invPrincipal, investedGross: invGross, investedNet: invNet,
      yield: invGross.sub(invPrincipal), total, missing: missing.isPositive() ? missing : z, pct, done: !missing.isPositive(),
      monthlyPlan: g.monthlyPlan ?? z, monthlyNeeded, monthsLeft, daysLeft: st.daysLeft, overdue: st.overdue,
      etaMonths: eta.months, etaDate: eta.date, etaWithYield: eta.withYield,
      investments: linked.map((x) => ({ ...x.inv, valuation: x.v })),
    };
  }

  /**
   * Em quantos meses chega à meta guardando o plano mensal: se há CDB vinculado, o aporte
   * mensal rende nele (CDI de hoje constante, líquido de IR); senão, sem rendimento.
   * Limite de 10 anos.
   */
  private goalEta(goalId: UUID, today: LocalDate, total: Money, missing: Money, linked: Investment[]) {
    if (!missing.isPositive()) return { months: 0, date: today, withYield: linked.length > 0 };
    const plan = this.L.listGoals().find((x) => x.id === goalId)?.monthlyPlan;
    const target = total.add(missing);
    const usable = linked.filter((i) => !i.maturity || i.maturity > addMonths(today, 1));
    if (usable.length && this.series.lastRate) {
      const into = (usable.find((i) => i.liquidity === 'daily') ?? usable[0]).id;
      const horizons = Array.from({ length: 120 }, (_, k) => ({ label: `${k + 1}`, months: k + 1 }));
      const earmark = this.L.goalSaved(goalId);
      const per = linked.map((inv) => projectCdb(this.series, this.position(inv), addDays(today, 1), { monthly: inv.id === into ? plan : undefined, horizons, currency: this.L.currency }));
      for (let k = 0; k < 120; k++) {
        const net = per.reduce((t, p) => t.add(p[k].net), earmark);
        if (net.compare(target) >= 0) return { months: k + 1, date: addMonths(today, k + 1), withYield: true };
      }
      return { months: null, date: undefined, withYield: true };
    }
    if (!plan?.isPositive()) return { months: null, date: undefined, withYield: false };
    const months = Number((missing.cents + plan.cents - 1n) / plan.cents);
    return months <= 120 ? { months, date: addMonths(today, months), withYield: false } : { months: null, date: undefined, withYield: false };
  }

  /** Evolução do dinheiro da meta: separado na conta + CDBs vinculados (líquido estimado). */
  goalHistory(goalId: UUID, today: LocalDate, maxPoints = 24): { date: LocalDate; earmarked: Money; invested: Money; total: Money }[] {
    const g = this.L.listGoals(true).find((x) => x.id === goalId);
    if (!g) throw new DomainError('GOAL_NOT_FOUND', 'Meta não encontrada');
    const linked = this.list(true).filter((i) => i.goalId === goalId);
    const dates: LocalDate[] = [];
    for (let m = competenceOf(g.createdOn); `${m}-01` <= today; m = competenceOf(addMonths(`${m}-01` as LocalDate, 1))) {
      const end = lastDay(m);
      dates.push(end < today ? end : today);
    }
    const pick = dates.length > maxPoints ? dates.slice(-maxPoints) : dates;
    return pick.map((d) => {
      const earmarked = this.L.goalSaved(goalId, d);
      const invested = linked.reduce((t, i) => t.add(this.calc.value(this.position(i), addDays(d, 1)).net), Money.zero(this.L.currency));
      return { date: d, earmarked, invested, total: earmarked.add(invested) };
    });
  }

  /**
   * Reserva planejada do mês para o planejamento diário: soma dos planos mensais das metas,
   * quanto já foi guardado no mês (separações + aportes nos CDBs vinculados − resgates) e o que falta.
   * Não é gasto de consumo; só reduz o quanto pode gastar.
   */
  reserve(month: Competence, before: LocalDate) {
    const first = `${month}-01` as LocalDate;
    const z = Money.zero(this.L.currency);
    const byGoal = this.L.listGoals().filter((g) => g.monthlyPlan?.isPositive() && g.createdOn <= lastDay(month)).map((g) => {
      const inWindow = (d: LocalDate) => d >= first && d < before && competenceOf(d) === month;
      const moves = this.L.listGoalMovements(g.id).filter((m) => inWindow(m.date)).reduce((t, m) => t.add(m.amount), z);
      const linked = new Set(this.list(true).filter((i) => i.goalId === g.id).map((i) => i.id));
      const aportes = this.lots.filter((l) => linked.has(l.investmentId) && inWindow(l.date)).reduce((t, l) => t.add(l.principal), z);
      const resg = this.redemptionsList.filter((r) => linked.has(r.investmentId) && inWindow(r.date)).reduce((t, r) => t.add(r.principal), z);
      const done = moves.add(aportes).sub(resg);
      const doneClamped = done.isPositive() ? done : z;
      const pending = g.monthlyPlan!.sub(doneClamped);
      return { goalId: g.id, name: g.name, plan: g.monthlyPlan!, done: doneClamped, pending: pending.isPositive() ? pending : z };
    });
    return {
      plan: byGoal.reduce((t, x) => t.add(x.plan), z),
      done: byGoal.reduce((t, x) => t.add(x.done), z),
      pending: byGoal.reduce((t, x) => t.add(x.pending), z),
      byGoal,
    };
  }

  /** Data a partir da qual valores dependem do CDI do dia (ainda não publicado). */
  expectedThrough(today: LocalDate): LocalDate {
    return previousBusinessDay(today);
  }

  // ---------- Validações ----------

  private require(id: UUID): Investment {
    const i = this.items.get(id);
    if (!i) throw new DomainError('INVESTMENT_NOT_FOUND', 'Investimento não encontrado');
    return i;
  }

  private requireGoal(id: UUID) {
    const g = this.L.listGoals().find((x) => x.id === id);
    if (!g) throw new DomainError('GOAL_NOT_FOUND', 'Meta não encontrada');
    return g;
  }

  /** Aplicação antes do início do histórico de CDI subestimaria o rendimento: recusa. */
  private checkHistory(d: LocalDate): void {
    const first = this.series.firstDate;
    if (first && d < first) {
      throw new DomainError('CDI_NO_HISTORY', `O histórico do CDI disponível começa em ${first.split('-').reverse().join('/')}`);
    }
  }

  private checkCalculable(d: LocalDate): void {
    if (!this.series.lastDate) throw new DomainError('CDI_EMPTY', 'Sem dados do CDI: não dá para calcular o resgate agora');
    const need = previousBusinessDay(d);
    if (this.series.lastDate < need) {
      throw new DomainError('CDI_STALE', `O CDI está atualizado só até ${this.series.lastDate.split('-').reverse().join('/')}; o resgate nessa data não pode ser calculado com segurança`);
    }
  }

  // ---------- Fotografia ----------

  toSnapshot() {
    return encode({ v: 1, items: this.items, lots: this.lots, redemptions: this.redemptionsList, cats: this.cats });
  }

  static fromSnapshot(L: FinancialLedger, snap: unknown, series?: CdiSeries): InvestmentBook {
    const b = new InvestmentBook(L, series);
    const d = decode(snap) as { v: number; items: Map<UUID, Investment>; lots: InvestmentLot[]; redemptions: InvestmentRedemption[]; cats: { income?: UUID; tax?: UUID } };
    if (d.v !== 1) throw new DomainError('SNAPSHOT_VERSION', 'Versão de dados de investimentos desconhecida');
    for (const [k, v] of d.items) b.items.set(k, v);
    b.lots.push(...d.lots);
    b.redemptionsList.push(...d.redemptions);
    b.cats = d.cats ?? {};
    return b;
  }
}
