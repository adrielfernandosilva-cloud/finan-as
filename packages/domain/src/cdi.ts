/**
 * CDI: série oficial (Banco Central, SGS 4389 = CDI anualizado base 252, % a.a.),
 * calendário de dias úteis e situação da atualização.
 *
 * Regras:
 * - Nunca inventa taxa: dia sem taxa publicada não rende (o cálculo para no último dia publicado).
 * - A fonte é trocável (interface CdiSource).
 * - Projeções usam uma série estendida explicitamente marcada como hipótese.
 */
import { addDays, isWeekend, type LocalDate } from './dates.ts';
import { DomainError } from './engine.ts';

// ---------- Calendário (feriados nacionais, como o da B3/ANBIMA) ----------

function easter(y: number): [number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return [Math.floor((h + l - 7 * m + 114) / 31), ((h + l - 7 * m + 114) % 31) + 1];
}

const holidayCache = new Map<number, Set<string>>();
/** Feriados nacionais com efeito no mercado: fixos + Carnaval (seg/ter), Sexta-feira Santa e Corpus Christi. */
export function brazilHolidays(year: number): Set<string> {
  let s = holidayCache.get(year);
  if (s) return s;
  const fixed = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '12-25'];
  if (year >= 2024) fixed.push('11-20'); // Dia da Consciência Negra (Lei 14.759/2023)
  s = new Set(fixed.map((md) => `${year}-${md}`));
  const [em, ed] = easter(year);
  const e = `${year}-${String(em).padStart(2, '0')}-${String(ed).padStart(2, '0')}` as LocalDate;
  for (const off of [-48, -47, -2, 60]) s.add(addDays(e, off));
  holidayCache.set(year, s);
  return s;
}

export function isBusinessDay(d: LocalDate): boolean {
  return !isWeekend(d) && !brazilHolidays(Number(d.slice(0, 4))).has(d);
}

export function nextBusinessDayAfter(d: LocalDate): LocalDate {
  let x = addDays(d, 1);
  while (!isBusinessDay(x)) x = addDays(x, 1);
  return x;
}

export function previousBusinessDay(d: LocalDate): LocalDate {
  let x = addDays(d, -1);
  while (!isBusinessDay(x)) x = addDays(x, -1);
  return x;
}

/** Dias úteis em [from, to). */
export function businessDaysBetween(from: LocalDate, to: LocalDate): number {
  let n = 0;
  for (let d = from; d < to; d = addDays(d, 1)) if (isBusinessDay(d)) n++;
  return n;
}

// ---------- Série ----------

export interface CdiPoint {
  date: LocalDate;
  /** Taxa anual em %, como publicada (ex.: "13.65"). */
  aa: string;
}

/** Trecho de dias úteis consecutivos (pelo calendário acima) com a mesma taxa. */
export type CdiRun = [from: LocalDate, to: LocalDate, aa: string];

const RATE_RE = /^\d{1,3}(\.\d{1,6})?$/;
function checkRate(aa: string, d: string): string {
  const v = Number(aa);
  if (!RATE_RE.test(aa) || !(v > 0) || v >= 100) throw new DomainError('CDI_RATE', `Taxa CDI inválida em ${d}: "${aa}"`);
  return aa;
}

/**
 * Fator diário do CDI com 8 casas (regra B3: (1 + DI/100)^(1/252) − 1, arredondado),
 * devolvido como inteiro em 1e-8.
 */
const dailyCache = new Map<string, bigint>();
export function dailyDiE8(aa: string): bigint {
  let v = dailyCache.get(aa);
  if (v === undefined) {
    v = BigInt(Math.round((Math.pow(1 + Number(aa) / 100, 1 / 252) - 1) * 1e8));
    dailyCache.set(aa, v);
  }
  return v;
}

export class CdiSeries {
  private readonly byDate: Map<string, string>;
  readonly dates: LocalDate[];
  /** Datas a partir das quais a taxa é hipótese de projeção (não publicada). */
  readonly assumedFrom?: LocalDate;

  private constructor(map: Map<string, string>, assumedFrom?: LocalDate) {
    this.byDate = map;
    this.dates = [...map.keys()].sort() as LocalDate[];
    this.assumedFrom = assumedFrom;
  }

  static empty(): CdiSeries {
    return new CdiSeries(new Map());
  }

  static fromPoints(points: readonly CdiPoint[]): CdiSeries {
    const m = new Map<string, string>();
    for (const p of points) m.set(p.date, checkRate(p.aa, p.date));
    return new CdiSeries(m);
  }

  static fromRuns(runs: readonly CdiRun[]): CdiSeries {
    const m = new Map<string, string>();
    for (const [from, to, aa] of runs) {
      checkRate(aa, from);
      if (from === to) {
        m.set(from, aa);
        continue;
      }
      if (!isBusinessDay(from) || !isBusinessDay(to) || to < from) throw new DomainError('CDI_RUN', `Trecho inválido ${from}..${to}`);
      for (let d = from; d <= to; d = nextBusinessDayAfter(d)) m.set(d, aa);
    }
    return new CdiSeries(m);
  }

  /** Compacta em trechos; a volta (fromRuns) reproduz exatamente os mesmos pontos. */
  toRuns(): CdiRun[] {
    const out: CdiRun[] = [];
    for (const d of this.dates) {
      const aa = this.byDate.get(d)!;
      const last = out[out.length - 1];
      if (last && last[2] === aa && isBusinessDay(last[0]) && isBusinessDay(d) && nextBusinessDayAfter(last[1]) === d) last[1] = d;
      else if (isBusinessDay(d)) out.push([d, d, aa]);
      else out.push([d, d, aa]); // dia publicado fora do calendário: fica como ponto isolado
    }
    return out;
  }

  toPoints(): CdiPoint[] {
    return this.dates.map((d) => ({ date: d, aa: this.byDate.get(d)! }));
  }

  rate(d: LocalDate): string | undefined {
    return this.byDate.get(d);
  }

  get size(): number {
    return this.dates.length;
  }

  get firstDate(): LocalDate | undefined {
    return this.dates[0];
  }

  /** Último dia com taxa publicada (ignora a parte hipotética). */
  get lastDate(): LocalDate | undefined {
    if (!this.assumedFrom) return this.dates[this.dates.length - 1];
    for (let i = this.dates.length - 1; i >= 0; i--) if (this.dates[i] < this.assumedFrom) return this.dates[i];
    return undefined;
  }

  get lastRate(): string | undefined {
    const d = this.lastDate;
    return d ? this.byDate.get(d) : undefined;
  }

  /** Junta pontos novos (a fonte é a verdade: um ponto republicado substitui o antigo). */
  merge(points: readonly CdiPoint[]): CdiSeries {
    if (this.assumedFrom) throw new DomainError('CDI_ASSUMED', 'Série de projeção não recebe dados oficiais');
    const m = new Map(this.byDate);
    for (const p of points) m.set(p.date, checkRate(p.aa, p.date));
    return new CdiSeries(m);
  }

  /**
   * Série para PROJEÇÃO: os dias úteis depois do último publicado, até `until`,
   * recebem a taxa `aa` (hipótese). Nunca usar para valores atuais.
   */
  withAssumed(aa: string, until: LocalDate): CdiSeries {
    checkRate(aa, until);
    const last = this.lastDate;
    if (!last) throw new DomainError('CDI_EMPTY', 'Sem dados do CDI para projetar');
    const m = new Map(this.byDate);
    const start = nextBusinessDayAfter(last);
    for (let d = start; d <= until; d = nextBusinessDayAfter(d)) m.set(d, aa);
    return new CdiSeries(m, start);
  }
}

// ---------- Situação da atualização ----------

export interface CdiSyncMeta {
  source: string;
  /** Última busca bem-sucedida (ISO). */
  fetchedAt?: string;
  /** Última tentativa, com ou sem sucesso (ISO). */
  lastAttemptAt?: string;
  /** Erro da última tentativa, se falhou. */
  lastError?: string;
}

export type CdiState = 'fresh' | 'stale' | 'empty';

/**
 * O BC publica o CDI de um dia útil no dia útil seguinte. Está em dia quando o último
 * dado é do dia útil anterior a hoje, ou do anterior a esse (tolerância de publicação).
 */
export function cdiStatus(series: CdiSeries, meta: CdiSyncMeta, today: LocalDate) {
  const last = series.lastDate;
  const expected = previousBusinessDay(today);
  const tolerance = previousBusinessDay(expected);
  const state: CdiState = !last ? 'empty' : last >= tolerance ? 'fresh' : 'stale';
  return {
    state,
    lastDate: last,
    rate: series.lastRate,
    expected,
    fetchedAt: meta.fetchedAt,
    lastAttemptAt: meta.lastAttemptAt,
    lastError: meta.lastError,
    source: meta.source,
    businessDaysBehind: last ? businessDaysBetween(addDays(last, 1), addDays(expected, 1)) : null,
  };
}

// ---------- Fontes ----------

export interface CdiSource {
  readonly name: string;
  fetchRange(from: LocalDate, to: LocalDate): Promise<CdiPoint[]>;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const br = (d: LocalDate) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

/**
 * API pública e gratuita do Banco Central (SGS). Série 4389: "Taxa de juros - CDI
 * anualizada base 252" (% a.a.). A API aceita no máximo 10 anos por consulta.
 */
export class BcbSgsSource implements CdiSource {
  readonly name: string;
  constructor(private readonly fetchFn: FetchLike = globalThis.fetch as unknown as FetchLike, readonly series = 4389, private readonly timeoutMs = 15000) {
    this.name = `Banco Central do Brasil (SGS ${series})`;
  }

  url(from: LocalDate, to: LocalDate): string {
    return `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${this.series}/dados?formato=json&dataInicial=${br(from)}&dataFinal=${br(to)}`;
  }

  async fetchRange(from: LocalDate, to: LocalDate): Promise<CdiPoint[]> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.url(from, to), { signal: ctl.signal, headers: { accept: 'application/json' } });
      // Sem dados no intervalo, a API responde 404 com mensagem; não é falha da fonte.
      if (res.status === 404) return [];
      if (!res.ok) throw new DomainError('CDI_SOURCE', `Banco Central respondeu ${res.status}`);
      return parseSgs(await res.json());
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError('CDI_SOURCE', `Banco Central indisponível: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Converte a resposta do SGS ([{data:"dd/mm/aaaa", valor:"13.65"}]) em pontos validados. */
export function parseSgs(body: unknown): CdiPoint[] {
  if (!Array.isArray(body)) throw new DomainError('CDI_FORMAT', 'Resposta do Banco Central em formato inesperado');
  return body.map((r) => {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String((r as { data?: unknown }).data ?? ''));
    const valor = String((r as { valor?: unknown }).valor ?? '').trim();
    if (!m) throw new DomainError('CDI_FORMAT', `Data inesperada: ${JSON.stringify(r)}`);
    const date = `${m[3]}-${m[2]}-${m[1]}` as LocalDate;
    return { date, aa: checkRate(valor, date) };
  });
}

/** Onde a série e a situação ficam guardadas (banco, arquivo, memória). */
export interface CdiStore {
  load(): Promise<{ series: CdiSeries; meta: CdiSyncMeta }>;
  save(series: CdiSeries, meta: CdiSyncMeta): Promise<void>;
}

/**
 * Atualiza a série: busca do último dia guardado (inclusive, para pegar republicações)
 * até hoje. Em falha, mantém os dados válidos e registra o erro — nunca preenche lacunas.
 */
export async function syncCdi(store: CdiStore, source: CdiSource, today: LocalDate, opts: { startIfEmpty: LocalDate; now?: () => Date }) {
  const now = (opts.now ?? (() => new Date()))().toISOString();
  const { series, meta } = await store.load();
  const from = series.lastDate ?? opts.startIfEmpty;
  try {
    const pts: CdiPoint[] = [];
    // Janelas de até 9 anos para respeitar o limite da API.
    for (let a = from; a <= today; ) {
      const y = Number(a.slice(0, 4)) + 9;
      const b = (`${y}${a.slice(4)}` as LocalDate) < today ? (`${y}${a.slice(4)}` as LocalDate) : today;
      pts.push(...(await source.fetchRange(a, b)));
      a = addDays(b, 1);
    }
    const next = series.merge(pts.filter((p) => p.date <= today));
    const m: CdiSyncMeta = { source: source.name, fetchedAt: now, lastAttemptAt: now };
    await store.save(next, m);
    return { ok: true as const, added: next.size - series.size, status: cdiStatus(next, m, today) };
  } catch (e) {
    const m: CdiSyncMeta = { ...meta, source: meta.source || source.name, lastAttemptAt: now, lastError: (e as Error).message };
    await store.save(series, m);
    return { ok: false as const, error: (e as Error).message, status: cdiStatus(series, m, today) };
  }
}

export class MemoryCdiStore implements CdiStore {
  constructor(public series = CdiSeries.empty(), public meta: CdiSyncMeta = { source: '' }) {}
  async load() {
    return { series: this.series, meta: { ...this.meta } };
  }
  async save(series: CdiSeries, meta: CdiSyncMeta) {
    this.series = series;
    this.meta = { ...meta };
  }
}
