/**
 * CDB pós-fixado (% do CDI): cálculo puro, sem estado.
 *
 * Fórmula (convenção B3): para cada dia útil k com CDI publicado,
 *   TDI_k = [(1 + DI_k/100)^(1/252) − 1]  (8 casas)
 *   fator  = Π (1 + TDI_k × p/100)         (16 casas, truncado a cada passo)
 *   valor  = principal × fator             (truncado no centavo)
 * Rende de D (data da aplicação, inclusive) até a data de avaliação (exclusive),
 * e para no vencimento. Dia sem CDI publicado não rende — nada é estimado.
 *
 * Impostos, por aporte (cada aporte tem sua própria idade):
 *   IOF regressivo nos 29 primeiros dias corridos, sobre o rendimento;
 *   IR regressivo (22,5% / 20% / 17,5% / 15%) sobre o rendimento menos o IOF.
 * Resgate parcial consome os aportes mais antigos primeiro (PEPS).
 */
import { Money } from './money.ts';
import { addDays, addMonths, type LocalDate } from './dates.ts';
import { DomainError } from './engine.ts';
import { CdiSeries, dailyDiE8 } from './cdi.ts';
import type { UUID } from './types.ts';

const E16 = 10n ** 16n;

export type Liquidity = 'daily' | 'maturity';

export interface CdbLot {
  id: UUID;
  date: LocalDate;
  principal: Money;
}

export interface CdbRedemptionPart {
  lotId: UUID;
  principal: Money;
  gross: Money;
  iof: Money;
  ir: Money;
}

export interface CdbRedemptionCalc {
  date: LocalDate;
  parts: CdbRedemptionPart[];
  gross: Money;
  principal: Money;
  yield: Money;
  iof: Money;
  ir: Money;
  net: Money;
}

export interface CdbRedemption extends CdbRedemptionCalc {
  id: UUID;
}

export interface CdbPosition {
  /** Percentual do CDI contratado, ex.: "110" ou "102.5". */
  pct: string;
  liquidity: Liquidity;
  maturity?: LocalDate;
  lots: readonly CdbLot[];
  redemptions: readonly CdbRedemption[];
}

/** "110" → 11000n (centésimos de ponto percentual). Aceita de 1% a 300% do CDI. */
export function pctE2(pct: string): bigint {
  const m = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(pct.trim());
  if (!m) throw new DomainError('CDB_PCT', `Percentual do CDI inválido: "${pct}"`);
  const v = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  if (v < 100n || v > 30000n) throw new DomainError('CDB_PCT', 'O percentual do CDI deve ficar entre 1% e 300%');
  return v;
}

export function calendarDays(from: LocalDate, to: LocalDate): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
}

/** Alíquota de IR em centésimos de ponto percentual (2250 = 22,5%). */
export function irRateE4(days: number): bigint {
  if (days <= 180) return 2250n;
  if (days <= 360) return 2000n;
  if (days <= 720) return 1750n;
  return 1500n;
}

const IOF_TABLE = [100, 96, 93, 90, 86, 83, 80, 76, 73, 70, 66, 63, 60, 56, 53, 50, 46, 43, 40, 36, 33, 30, 26, 23, 20, 16, 13, 10, 6, 3];
/** Percentual do rendimento retido como IOF (Decreto 6.306/2007, anexo): zero a partir de 30 dias. */
export function iofPct(days: number): bigint {
  return BigInt(days >= 30 ? 0 : IOF_TABLE[Math.max(0, days)]);
}

/** Impostos sobre um rendimento, com a idade em dias corridos. */
export function taxesOn(yieldCents: bigint, days: number): { iof: bigint; ir: bigint } {
  if (yieldCents <= 0n) return { iof: 0n, ir: 0n };
  const iof = (yieldCents * iofPct(days)) / 100n;
  const ir = ((yieldCents - iof) * irRateE4(days)) / 10000n;
  return { iof, ir };
}

export interface LotValuation {
  lotId: UUID;
  date: LocalDate;
  principal: Money;
  gross: Money;
  yield: Money;
  days: number;
  irPct: number;
  iofPct: number;
  iof: Money;
  ir: Money;
  net: Money;
}

export interface CdbValuation {
  at: LocalDate;
  /** Último dia útil cujo CDI entrou no cálculo. */
  accruedThrough?: LocalDate;
  matured: boolean;
  principal: Money;
  gross: Money;
  yield: Money;
  iof: Money;
  ir: Money;
  net: Money;
  lots: LotValuation[];
}

interface Index {
  dates: LocalDate[];
  cum: bigint[];
}

export class CdbCalculator {
  private readonly indexes = new Map<bigint, Index>();
  constructor(readonly series: CdiSeries, readonly currency = 'BRL') {}

  /** Produtório acumulado por percentual: cum[i] = fator dos dias dates[0..i-1]. */
  private index(p: bigint): Index {
    let ix = this.indexes.get(p);
    if (!ix) {
      const dates = this.series.dates;
      const cum: bigint[] = [E16];
      let acc = E16;
      for (const d of dates) {
        // 1 + TDI × p/100, em 1e-16: TDI (1e-8) × p (1e-4 de %) × 1e4 → exato.
        const term = E16 + dailyDiE8(this.series.rate(d)!) * p * 10000n;
        acc = (acc * term) / E16;
        cum.push(acc);
      }
      ix = { dates, cum };
      this.indexes.set(p, ix);
    }
    return ix;
  }

  private lowerBound(dates: LocalDate[], d: LocalDate): number {
    let lo = 0, hi = dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Fator (1e-16) dos dias com CDI em [from, to). */
  factor(pct: string, from: LocalDate, to: LocalDate): { factor: bigint; through?: LocalDate; days: number } {
    if (to <= from) return { factor: E16, days: 0 };
    const ix = this.index(pctE2(pct));
    const i = this.lowerBound(ix.dates, from), j = this.lowerBound(ix.dates, to);
    if (j <= i) return { factor: E16, days: 0 };
    return { factor: (ix.cum[j] * E16) / ix.cum[i], through: ix.dates[j - 1], days: j - i };
  }

  /** Principal restante de cada aporte depois dos resgates até `at` (inclusive, ou exclusive se `beforeOn`). */
  private remaining(pos: CdbPosition, at: LocalDate, exclusive = false): Map<UUID, bigint> {
    const rem = new Map(pos.lots.map((l) => [l.id, l.principal.cents]));
    for (const r of pos.redemptions) {
      if (exclusive ? r.date >= at : r.date > at) continue;
      for (const p of r.parts) rem.set(p.lotId, (rem.get(p.lotId) ?? 0n) - p.principal.cents);
    }
    return rem;
  }

  /**
   * Posição em `at` (fim do dia, depois dos resgates do dia).
   * Os impostos mostram o que seria retido num resgate nessa data.
   */
  value(pos: CdbPosition, at: LocalDate, opts: { beforeRedemptionsOn?: boolean } = {}): CdbValuation {
    const end = pos.maturity && pos.maturity < at ? pos.maturity : at;
    const rem = this.remaining(pos, at, opts.beforeRedemptionsOn);
    const lots: LotValuation[] = [];
    let through: LocalDate | undefined;
    for (const l of [...pos.lots].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1))) {
      if (l.date > at) continue;
      const principal = rem.get(l.id) ?? 0n;
      if (principal <= 0n) continue;
      const f = this.factor(pos.pct, l.date, end);
      if (f.through && (!through || f.through > through)) through = f.through;
      const gross = (principal * f.factor) / E16;
      const y = gross - principal;
      const days = calendarDays(l.date, end);
      const t = taxesOn(y, days);
      lots.push({
        lotId: l.id, date: l.date, days,
        principal: this.m(principal), gross: this.m(gross), yield: this.m(y),
        irPct: Number(irRateE4(days)) / 100, iofPct: Number(iofPct(days)),
        iof: this.m(t.iof), ir: this.m(t.ir), net: this.m(gross - t.iof - t.ir),
      });
    }
    const sum = (k: 'principal' | 'gross' | 'yield' | 'iof' | 'ir' | 'net') => Money.sum(lots.map((l) => l[k]), this.currency);
    return {
      at, accruedThrough: through, matured: !!pos.maturity && at >= pos.maturity,
      principal: sum('principal'), gross: sum('gross'), yield: sum('yield'),
      iof: sum('iof'), ir: sum('ir'), net: sum('net'), lots,
    };
  }

  /** Calcula um resgate (bruto informado, ou tudo), consumindo os aportes mais antigos primeiro. */
  redemption(pos: CdbPosition, date: LocalDate, gross: Money | 'all'): CdbRedemptionCalc {
    if (pos.liquidity === 'maturity' && pos.maturity && date < pos.maturity) {
      throw new DomainError('CDB_LOCKED', `Este CDB só pode ser resgatado no vencimento (${pos.maturity.split('-').reverse().join('/')})`);
    }
    const last = pos.redemptions.reduce<LocalDate | undefined>((a, r) => (!a || r.date > a ? r.date : a), undefined);
    if (last && date < last) throw new DomainError('CDB_REDEEM_ORDER', 'Já há resgate em data posterior');
    const v = this.value(pos, date);
    if (!v.gross.isPositive()) throw new DomainError('CDB_EMPTY', 'Não há saldo neste investimento nessa data');
    const want = gross === 'all' ? v.gross.cents : gross.cents;
    if (want <= 0n) throw new DomainError('NON_POSITIVE', 'Informe um valor maior que zero');
    if (want > v.gross.cents) throw new DomainError('CDB_INSUFFICIENT', `O saldo bruto nessa data é ${v.gross.format()}`);
    let need = want;
    const parts: CdbRedemptionPart[] = [];
    for (const l of v.lots) {
      if (need <= 0n) break;
      const take = need < l.gross.cents ? need : l.gross.cents;
      const principal = take === l.gross.cents ? l.principal.cents : (l.principal.cents * take + l.gross.cents / 2n) / l.gross.cents;
      const t = taxesOn(take - principal, l.days);
      parts.push({ lotId: l.lotId, principal: this.m(principal), gross: this.m(take), iof: this.m(t.iof), ir: this.m(t.ir) });
      need -= take;
    }
    const s = (k: 'principal' | 'gross' | 'iof' | 'ir') => Money.sum(parts.map((p) => p[k]), this.currency);
    const g = s('gross'), p = s('principal'), iof = s('iof'), ir = s('ir');
    return { date, parts, gross: g, principal: p, yield: g.sub(p), iof, ir, net: g.sub(iof).sub(ir) };
  }

  private m(c: bigint): Money {
    return Money.fromCents(c, this.currency);
  }
}

export interface ProjectionPoint {
  label: string;
  date: LocalDate;
  invested: Money;
  gross: Money;
  yield: Money;
  taxes: Money;
  netYield: Money;
  net: Money;
  /** Vence antes do horizonte: valores na data do vencimento. */
  cappedAtMaturity: boolean;
}

export const HORIZONS: { label: string; months?: number; days?: number }[] = [
  { label: '30 dias', days: 30 },
  { label: '3 meses', months: 3 },
  { label: '6 meses', months: 6 },
  { label: '1 ano', months: 12 },
  { label: '2 anos', months: 24 },
  { label: '5 anos', months: 60 },
];

/**
 * Projeção: a partir do último CDI publicado, supõe a taxa `aa` constante.
 * Aportes mensais futuros (opcionais) entram no mesmo dia do mês de `today`.
 * É estimativa: o CDI futuro muda.
 */
export function projectCdb(
  series: CdiSeries,
  pos: CdbPosition,
  today: LocalDate,
  opts: { aa?: string; monthly?: Money; horizons?: typeof HORIZONS; currency?: string } = {},
): ProjectionPoint[] {
  const aa = opts.aa ?? series.lastRate;
  if (!aa) throw new DomainError('CDI_EMPTY', 'Sem dados do CDI para projetar');
  const hs = opts.horizons ?? HORIZONS;
  const dates = hs.map((h) => (h.days ? addDays(today, h.days) : addMonths(today, h.months!)));
  const until = dates.reduce((a, b) => (a > b ? a : b));
  const ext = series.withAssumed(aa, until);
  const calc = new CdbCalculator(ext, opts.currency);
  const extra: CdbLot[] = [];
  if (opts.monthly?.isPositive()) {
    for (let i = 1; ; i++) {
      const d = addMonths(today, i);
      if (d > until || (pos.maturity && d >= pos.maturity)) break;
      extra.push({ id: `proj-${i}` as UUID, date: d, principal: opts.monthly });
    }
  }
  return hs.map((h, i) => {
    const capped = !!pos.maturity && pos.maturity < dates[i];
    const at = capped ? pos.maturity! : dates[i];
    const p: CdbPosition = { ...pos, lots: [...pos.lots, ...extra.filter((l) => l.date <= at)] };
    const v = calc.value(p, at);
    const taxes = v.iof.add(v.ir);
    return { label: h.label, date: at, invested: v.principal, gross: v.gross, yield: v.yield, taxes, netYield: v.yield.sub(taxes), net: v.net, cappedAtMaturity: capped };
  });
}
