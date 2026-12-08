/**
 * Importação de extratos bancários (OFX e CSV).
 *
 * Etapas, todas puras e testáveis:
 *   1. decodeStatement: bytes → texto (UTF-8 ou Windows-1252, comum em bancos brasileiros)
 *   2. parseOfx / parseCsv: texto → transações normalizadas
 *   3. planImport: compara com o razão e decide, linha a linha, o que é novo,
 *      o que já está lançado (concilia) e o que já foi importado (ignora)
 *   4. a aplicação confirma e executa os comandos pelo motor, com referência externa
 *      única por conta: importar o mesmo arquivo de novo não duplica nada.
 */
import { Money } from './money.ts';
import { addDays, date as toDate, type LocalDate } from './dates.ts';
import type { FinancialLedger } from './ledger.ts';
import { entryAmount } from './engine.ts';
import type { Category, JournalEntry, UUID } from './types.ts';

export interface StatementTx {
  /** Identificador estável da transação no banco (FITID) ou gerado a partir do conteúdo. */
  externalId: string;
  date: LocalDate;
  /** Positivo = entrou na conta; negativo = saiu. */
  amount: Money;
  description: string;
}

export interface Statement {
  format: 'ofx' | 'csv';
  bankName?: string;
  accountNumber?: string;
  transactions: StatementTx[];
  /** Saldo informado pelo banco, quando o arquivo traz (OFX: LEDGERBAL). */
  ledgerBalance?: { amount: Money; date: LocalDate };
  warnings: string[];
}

export class ImportError extends Error {
  override name = 'ImportError';
}

// ---------------------------------------------------------------------------
// 1. Decodificação
// ---------------------------------------------------------------------------

export function decodeStatement(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// ---------------------------------------------------------------------------
// 2a. OFX (SGML 1.x sem tags de fechamento, ou XML 2.x)
// ---------------------------------------------------------------------------

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
  return m ? m[1].trim() : undefined;
}

function ofxDate(s: string | undefined): LocalDate {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(s ?? '');
  if (!m) throw new ImportError(`Data inválida no OFX: "${s}"`);
  return toDate(`${m[1]}-${m[2]}-${m[3]}`);
}

/** Valores OFX usam ponto decimal, mas alguns bancos exportam com vírgula. */
function ofxAmount(s: string | undefined): Money {
  if (!s) throw new ImportError('Transação sem valor no OFX');
  const v = s.replace(/\s/g, '').replace(',', '.');
  const m = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(v);
  if (!m) throw new ImportError(`Valor inválido no OFX: "${s}"`);
  const frac = (m[3] ?? '').padEnd(2, '0');
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) throw new ImportError(`Valor com mais de 2 casas: "${s}"`);
  const cents = BigInt(m[2]) * 100n + BigInt(frac.slice(0, 2));
  return Money.fromCents(m[1] === '-' ? -cents : cents);
}

const clean = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

export function parseOfx(text: string): Statement {
  if (!/<OFX>/i.test(text)) throw new ImportError('Arquivo não parece ser OFX (falta a marca <OFX>)');
  const warnings: string[] = [];
  const cur = tag(text, 'CURDEF');
  if (cur && cur.toUpperCase() !== 'BRL') warnings.push(`Moeda do extrato é ${cur}; a v1 trabalha só com BRL.`);
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]);
  const seen = new Map<string, number>();
  const transactions = blocks.map((b, i) => {
    const date = ofxDate(tag(b, 'DTPOSTED'));
    const amount = ofxAmount(tag(b, 'TRNAMT'));
    const description = clean([tag(b, 'NAME'), tag(b, 'MEMO')].filter(Boolean).join(' - ')) || 'Sem descrição';
    let externalId = tag(b, 'FITID') || `gerado:${date}:${amount.toDecimalString()}:${description}`;
    // Alguns bancos repetem FITID dentro do mesmo arquivo; desambigua pela ordem.
    const n = seen.get(externalId) ?? 0;
    seen.set(externalId, n + 1);
    if (n > 0) {
      warnings.push(`Identificador repetido no arquivo (${externalId}); tratado como transação distinta na linha ${i + 1}.`);
      externalId = `${externalId}#${n + 1}`;
    }
    return { externalId, date, amount, description };
  });
  const balAmt = tag(text, 'BALAMT');
  const balDate = tag(text.split(/<LEDGERBAL>/i)[1] ?? '', 'DTASOF');
  return {
    format: 'ofx',
    bankName: tag(text, 'ORG') ?? tag(text, 'BANKID'),
    accountNumber: tag(text, 'ACCTID'),
    transactions,
    ledgerBalance: balAmt && balDate ? { amount: ofxAmount(balAmt), date: ofxDate(balDate) } : undefined,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 2b. CSV (Nubank, Inter, Itaú e planilhas genéricas)
// ---------------------------------------------------------------------------

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

function csvDate(s: string): LocalDate {
  let m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (m) return toDate(`${m[3]}-${m[2]}-${m[1]}`);
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return toDate(`${m[1]}-${m[2]}-${m[3]}`);
  m = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(s);
  if (m) return toDate(`20${m[3]}-${m[2]}-${m[1]}`);
  throw new ImportError(`Data não reconhecida: "${s}"`);
}

/** Aceita "-1.234,56", "-1234.56", "R$ 10,00", "(10,00)" e "10,00 D". */
export function csvAmount(raw: string): Money {
  let s = raw.replace(/R\$|\s/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/[dD]$/.test(s)) { neg = true; s = s.slice(0, -1); }
  if (/[cC]$/.test(s)) s = s.slice(0, -1);
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new ImportError(`Valor não reconhecido: "${raw}"`);
  const cents = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  return Money.fromCents(neg ? -cents : cents);
}

export function parseCsv(text: string): Statement {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new ImportError('CSV vazio ou sem linhas de transação');
  const sep = (lines[0].match(/;/g)?.length ?? 0) > (lines[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  const head = splitCsvLine(lines[0], sep).map(norm);
  const find = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const iDate = find('data', 'date', 'dt');
  const iAmt = find('valor', 'amount', 'quantia', 'montante');
  const iDesc = find('descricao', 'historico', 'description', 'title', 'lancamento', 'estabelecimento', 'memo');
  const iId = find('identificador', 'id', 'fitid', 'codigo');
  const iCred = find('credito', 'entrada');
  const iDeb = find('debito', 'saida');
  if (iDate < 0 || (iAmt < 0 && (iCred < 0 || iDeb < 0))) {
    throw new ImportError('Não encontrei as colunas de data e valor. O cabeçalho precisa ter "Data" e "Valor" (ou "Crédito" e "Débito").');
  }
  const warnings: string[] = [];
  if (head.includes('title') && head.includes('amount') && !head.includes('identificador')) {
    warnings.push('Parece um CSV de fatura de cartão (gastos positivos). Cartões entram num próximo marco; os valores foram lidos como saídas.');
  }
  const cardLike = warnings.length > 0;
  const seen = new Map<string, number>();
  const transactions: StatementTx[] = [];
  lines.slice(1).forEach((line, idx) => {
    const c = splitCsvLine(line, sep);
    if (c.every((x) => !x)) return;
    if (/saldo/i.test(c[iDesc] ?? '') && !c[iAmt]) return;
    try {
      const date = csvDate(c[iDate]);
      let amount: Money;
      if (iAmt >= 0) amount = csvAmount(c[iAmt]);
      else {
        const cr = c[iCred] ? csvAmount(c[iCred]).abs() : Money.zero();
        const db = c[iDeb] ? csvAmount(c[iDeb]).abs() : Money.zero();
        amount = cr.sub(db);
      }
      if (cardLike) amount = amount.neg();
      if (amount.isZero()) return;
      const description = clean(iDesc >= 0 ? c[iDesc] || 'Sem descrição' : 'Sem descrição');
      const base = iId >= 0 && c[iId] ? c[iId] : `gerado:${date}:${amount.toDecimalString()}:${norm(description)}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      transactions.push({ externalId: n ? `${base}#${n + 1}` : base, date, amount, description });
    } catch (e) {
      warnings.push(`Linha ${idx + 2} ignorada: ${(e as Error).message}`);
    }
  });
  if (!transactions.length) throw new ImportError('Nenhuma transação válida no CSV');
  return { format: 'csv', transactions, warnings };
}

export function parseStatement(text: string, fileName = ''): Statement {
  if (/<OFX>/i.test(text) || /\.ofx$/i.test(fileName)) return parseOfx(text);
  return parseCsv(text);
}

// ---------------------------------------------------------------------------
// 3. Plano de importação: conciliação e sugestões
// ---------------------------------------------------------------------------

export type RowStatus =
  | 'new'            // não existe no sistema: será criado
  | 'matched'        // já lançado à mão: será conciliado, sem novo lançamento
  | 'imported'       // esta linha do extrato já entrou antes: ignorada
  | 'blocked';       // anterior ao saldo inicial da conta: não pode entrar

export interface Suggestion {
  kind: 'expense' | 'income' | 'transfer';
  categoryId?: UUID;
  /** Para transferência: a outra conta própria. */
  otherAccountId?: UUID;
  reason: string;
}

export interface ImportRow {
  tx: StatementTx;
  status: RowStatus;
  matchEntryId?: UUID;
  suggestion: Suggestion;
}

const RULES: [RegExp, string][] = [
  [/\buber\b|99 ?(app|pop|taxi)|cabify/i, 'Uber'],
  [/posto|shell|ipiranga|petrobras|br mania|combust/i, 'Combustível'],
  [/ifood|rappi|delivery|ze delivery/i, 'Delivery'],
  [/mercado|atacad|carrefour|assai|pao de acucar|hortifruti|supermerc|feira/i, 'Mercado'],
  [/restaurante|lanchonete|padaria|cafe|bar |pizz|burger|sushi|japon/i, 'Restaurante'],
  [/enel|light|cemig|copel|celesc|coelba|energia|eletropaulo|equatorial/i, 'Energia'],
  [/vivo|claro|tim |oi |net |internet|fibra/i, 'Internet'],
  [/aluguel|condominio|imobili/i, 'Aluguel'],
  [/farmacia|drogaria|droga ?raia|pague menos|drogasil/i, 'Farmácia'],
  [/spotify|netflix|disney|prime video|youtube|hbo|deezer|apple\.com/i, 'Assinaturas'],
  [/salario|folha de pagamento|pagto salario|proventos/i, 'Salário'],
];

/**
 * Decide o destino de cada linha do extrato.
 * Conciliação: mesmo valor na mesma conta, até 3 dias de diferença, ainda não conciliado.
 * Sugestão: 1) lançamento anterior com a mesma descrição; 2) palavras-chave; 3) nome de outra conta própria → transferência.
 */
export function planImport(L: FinancialLedger, accountId: UUID | null, st: Statement): ImportRow[] {
  // accountId null = conta nova que será criada a partir do extrato: nada a conciliar.
  const acc = accountId ? L.getAccount(accountId) : undefined;
  const opening = accountId ? L.openingDate(accountId) : undefined;
  const entries = L.listEntries();
  const cats = L.listCategories().filter((c) => !c.archived);
  const byName = (name: string, kind: 'income' | 'expense') => cats.find((c) => norm(c.name) === norm(name) && c.kind === kind);
  const fallback = (kind: 'income' | 'expense') =>
    cats.find((c) => c.kind === kind && /^outr/.test(norm(c.name))) ?? cats.find((c) => c.kind === kind);
  const claimed = new Set<UUID>();
  const others = L.listAccounts().filter((a) => a.id !== accountId && a.active);

  const delta = (e: JournalEntry) =>
    e.lines.filter((l) => l.ledgerAccountId === acc!.ledgerAccountId).reduce((t, l) => t.add(l.amount), Money.zero());

  const history = new Map<string, Category>();
  for (const e of entries) {
    const line = e.lines.find((l) => l.categoryId);
    const cat = line && !e.reversesEntryId ? cats.find((c) => c.id === line.categoryId) : undefined;
    if (cat) history.set(norm(e.description), cat); // categorias arquivadas não viram sugestão
  }

  return st.transactions.map((tx) => {
    const kind = tx.amount.isNegative() ? 'expense' : 'income';
    if (accountId) {
      const ref = { accountId, externalId: tx.externalId };
      if (L.entryForExternal(ref)) {
        return { tx, status: 'imported', matchEntryId: L.entryForExternal(ref), suggestion: { kind, reason: 'Já importada antes' } };
      }
      if (opening && tx.date < opening) {
        return { tx, status: 'blocked', suggestion: { kind, reason: `Anterior ao saldo inicial da conta (${opening.split('-').reverse().join('/')})` } };
      }
    }

    // Conciliação com lançamentos manuais
    const window = new Set(Array.from({ length: 7 }, (_, i) => addDays(tx.date, i - 3)));
    const candidates = !accountId ? [] : entries
      .filter((e) => window.has(e.settlementDate) && !claimed.has(e.id) && !L.isReconciled(e.id, accountId) && delta(e).equals(tx.amount)
        // Excluídos e anulados não contam; estornos comuns e compras estornadas em parte, sim.
        && (e.reversesEntryId ? L.eventTypeOf(e.id) === 'reversal' : L.reversedAmount(e.id).compare(entryAmount(e)) < 0))
      .sort((a, b) => Math.abs(Date.parse(a.settlementDate) - Date.parse(tx.date)) - Math.abs(Date.parse(b.settlementDate) - Date.parse(tx.date)));
    if (accountId && candidates[0]) {
      claimed.add(candidates[0].id);
      return { tx, status: 'matched', matchEntryId: candidates[0].id, suggestion: { kind, reason: 'Mesmo valor e data próxima de um lançamento seu' } };
    }

    // Sugestões para linhas novas
    const d = norm(tx.description);
    const other = others.find((a) => norm(a.name).length >= 4 && d.includes(norm(a.name)));
    if (other || /aplicacao|resgate|transferencia entre contas|mesma titularidade/.test(d)) {
      if (other) return { tx, status: 'new', suggestion: { kind: 'transfer', otherAccountId: other.id, reason: `Cita sua conta ${other.name}` } };
    }
    const hist = [...history.entries()].find(([k]) => k.length >= 4 && (d.includes(k) || k.includes(d)));
    if (hist && hist[1].kind === kind) {
      return { tx, status: 'new', suggestion: { kind, categoryId: hist[1].id, reason: 'Igual a um lançamento anterior' } };
    }
    for (const [re, name] of RULES) {
      if (re.test(d)) {
        const c = byName(name, kind);
        if (c) return { tx, status: 'new', suggestion: { kind, categoryId: c.id, reason: 'Palavra-chave na descrição' } };
      }
    }
    return { tx, status: 'new', suggestion: { kind, categoryId: fallback(kind)?.id, reason: 'Sem pista; revise a categoria' } };
  });
}

/** Saldo inicial que faz o saldo final bater com o banco, para criar uma conta nova a partir do extrato. */
export function impliedOpening(st: Statement): { amount: Money; date: LocalDate } | undefined {
  if (!st.ledgerBalance || !st.transactions.length) return undefined;
  const upTo = st.transactions.filter((t) => t.date <= st.ledgerBalance!.date);
  const sum = Money.sum(upTo.map((t) => t.amount));
  const first = st.transactions.map((t) => t.date).sort()[0];
  return { amount: st.ledgerBalance.amount.sub(sum), date: addDays(first, -1) };
}
