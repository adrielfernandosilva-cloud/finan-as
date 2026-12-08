/**
 * Datas financeiras como strings ISO "AAAA-MM-DD", sem fuso horário.
 * Evita o erro clássico de Date em UTC exibir o dia anterior no Brasil.
 */
export type LocalDate = string & { readonly __brand: 'LocalDate' };
/** Mês de competência "AAAA-MM". */
export type Competence = string & { readonly __brand: 'Competence' };

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function date(s: string): LocalDate {
  const m = DATE_RE.exec(s);
  if (!m) throw new Error(`Data inválida: "${s}"`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new Error(`Data inexistente: "${s}"`);
  }
  return s as LocalDate;
}

export function competence(s: string): Competence {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) throw new Error(`Competência inválida: "${s}"`);
  return s as Competence;
}

export function competenceOf(d: LocalDate): Competence {
  return d.slice(0, 7) as Competence;
}

function toUtc(d: LocalDate): Date {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day));
}

function fromUtc(d: Date): LocalDate {
  return d.toISOString().slice(0, 10) as LocalDate;
}

export function addDays(d: LocalDate, n: number): LocalDate {
  const x = toUtc(d);
  x.setUTCDate(x.getUTCDate() + n);
  return fromUtc(x);
}

/** Soma meses mantendo o dia; se o dia não existir no mês, usa o último dia. */
export function addMonths(d: LocalDate, n: number, dayOfMonth?: number): LocalDate {
  const [y, m, day] = d.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(dayOfMonth ?? day, last));
  return fromUtc(target);
}

export function compareDates(a: LocalDate, b: LocalDate): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isWeekend(d: LocalDate): boolean {
  const wd = toUtc(d).getUTCDay();
  return wd === 0 || wd === 6;
}

/** Próximo dia útil (inclusive), considerando fins de semana e feriados informados. */
export function nextBusinessDay(d: LocalDate, holidays: ReadonlySet<string>): LocalDate {
  let x = d;
  while (isWeekend(x) || holidays.has(x)) x = addDays(x, 1);
  return x;
}

export function daysInMonth(c: Competence): LocalDate[] {
  const first = date(`${c}-01`);
  const out: LocalDate[] = [];
  for (let d = first; competenceOf(d) === c; d = addDays(d, 1)) out.push(d);
  return out;
}
