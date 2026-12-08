/** Importação de extratos: leitura, conciliação, duplicidade e conferência de saldo. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DomainError, FinancialLedger, Money, date, decodeStatement, parseCsv, parseOfx, parseStatement,
  planImport, impliedOpening, csvAmount, ImportError,
} from '../src/index.ts';

const R = (s: string) => Money.parse(s);

const OFX_SGML = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
CHARSET:1252

<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20261128120000[-3:BRT]<LANGUAGE>POR<FI><ORG>NU PAGAMENTOS S.A.<FID>260</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL
<BANKACCTFROM><BANKID>0260<ACCTID>1234567-8<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST><DTSTART>20261101<DTEND>20261128
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103000000[-3:BRT]<TRNAMT>-37.80<FITID>a1<MEMO>Uber *Trip</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261105<TRNAMT>6500.00<FITID>a2<MEMO>Salário ACME LTDA</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261111<TRNAMT>-64.30<FITID>a3<MEMO>Drogaria São João</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261113<TRNAMT>-48,90<FITID>a4<MEMO>IFOOD *Restaurante</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261115<TRNAMT>-1000.00<FITID>a5<MEMO>Transferência para Poupança</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261116<TRNAMT>-250.00<FITID>a6<MEMO>Aplicação Poupança</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL><BALAMT>9299.00<DTASOF>20261128</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

function latin1(s: string): Uint8Array {
  return Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff));
}

describe('leitura de arquivos', () => {
  test('OFX SGML em Windows-1252, com vírgula decimal e fuso na data', () => {
    const text = decodeStatement(latin1(OFX_SGML));
    const st = parseOfx(text);
    assert.equal(st.transactions.length, 6);
    assert.equal(st.bankName, 'NU PAGAMENTOS S.A.');
    assert.equal(st.transactions[1].description, 'Salário ACME LTDA', 'acentos preservados');
    assert.equal(st.transactions[0].date, '2026-11-03');
    assert.equal(st.transactions[3].amount.toDecimalString(), '-48.90');
    assert.equal(st.ledgerBalance?.amount.toDecimalString(), '9299.00');
    assert.equal(st.ledgerBalance?.date, '2026-11-28');
  });

  test('OFX XML com tags de fechamento e FITID repetido', () => {
    const xml = `<?xml version="1.0"?><OFX><BANKTRANLIST>
      <STMTTRN><DTPOSTED>20261101</DTPOSTED><TRNAMT>-10.00</TRNAMT><FITID>X</FITID><NAME>Padaria</NAME></STMTTRN>
      <STMTTRN><DTPOSTED>20261101</DTPOSTED><TRNAMT>-10.00</TRNAMT><FITID>X</FITID><NAME>Padaria</NAME></STMTTRN>
      </BANKTRANLIST></OFX>`;
    const st = parseOfx(xml);
    assert.deepEqual(st.transactions.map((t) => t.externalId), ['X', 'X#2']);
    assert.equal(st.warnings.length, 1);
  });

  test('CSV da conta Nubank', () => {
    const st = parseCsv('Data,Valor,Identificador,Descrição\n03/11/2026,-37.80,abc-1,Compra no débito - Uber\n05/11/2026,6500.00,abc-2,"Transferência recebida - ACME, LTDA"\n');
    assert.equal(st.transactions.length, 2);
    assert.equal(st.transactions[1].description, 'Transferência recebida - ACME, LTDA');
    assert.equal(st.transactions[0].externalId, 'abc-1');
  });

  test('CSV com ponto e vírgula, colunas de crédito e débito, sem identificador', () => {
    const st = parseCsv('Data;Histórico;Crédito;Débito\n01/11/2026;Saldo anterior;;\n02/11/2026;PIX RECEBIDO;1.234,56;\n02/11/2026;PIX RECEBIDO;1.234,56;\n03/11/2026;TARIFA;;12,90\n');
    assert.deepEqual(st.transactions.map((t) => t.amount.toDecimalString()), ['1234.56', '1234.56', '-12.90']);
    assert.notEqual(st.transactions[0].externalId, st.transactions[1].externalId, 'linhas iguais viram transações distintas');
    // Mesmo arquivo lido de novo gera os mesmos identificadores
    const again = parseCsv('Data;Histórico;Crédito;Débito\n02/11/2026;PIX RECEBIDO;1.234,56;\n02/11/2026;PIX RECEBIDO;1.234,56;\n03/11/2026;TARIFA;;12,90\n');
    assert.deepEqual(again.transactions.map((t) => t.externalId), st.transactions.map((t) => t.externalId));
  });

  test('valores em formatos brasileiros', () => {
    assert.equal(csvAmount('R$ -1.234,56').toDecimalString(), '-1234.56');
    assert.equal(csvAmount('(10,00)').toDecimalString(), '-10.00');
    assert.equal(csvAmount('10,00 D').toDecimalString(), '-10.00');
    assert.equal(csvAmount('1,234.56').toDecimalString(), '1234.56');
  });

  test('erros claros para arquivo errado', () => {
    assert.throws(() => parseCsv('nome,idade\nAna,30'), ImportError);
    assert.throws(() => parseOfx('não é ofx'), ImportError);
    assert.equal(parseStatement(OFX_SGML, 'extrato.ofx').format, 'ofx');
  });
});

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  const po = L.openAccount({ name: 'Poupança', type: 'savings' });
  const sal = L.createCategory({ name: 'Salário', kind: 'income' });
  L.createCategory({ name: 'Outras receitas', kind: 'income' });
  const tra = L.createCategory({ name: 'Transporte', kind: 'expense' });
  const ube = L.createCategory({ name: 'Uber', kind: 'expense', parentId: tra.id });
  const ali = L.createCategory({ name: 'Alimentação', kind: 'expense' });
  const del = L.createCategory({ name: 'Delivery', kind: 'expense', parentId: ali.id });
  const out = L.createCategory({ name: 'Outros', kind: 'expense' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('3200'), date: date('2026-10-01') }, { idempotencyKey: 'o1' });
  L.execute({ type: 'expense', accountId: nu.id, date: date('2026-11-04'), description: 'Uber centro', paymentMethod: 'pix', splits: [{ categoryId: ube.id, amount: R('37.80') }] }, { idempotencyKey: 'm1' });
  L.execute({ type: 'income', accountId: nu.id, date: date('2026-11-05'), description: 'Salário novembro', splits: [{ categoryId: sal.id, amount: R('6500') }] }, { idempotencyKey: 'm2' });
  L.execute({ type: 'transfer', fromAccountId: nu.id, toAccountId: po.id, amount: R('1000'), date: date('2026-11-15') }, { idempotencyKey: 'm3' });
  return { L, nu, po, ube, del, out, sal };
}

function apply(L: FinancialLedger, accountId: string, rows: ReturnType<typeof planImport>) {
  for (const r of rows) {
    const ref = { accountId, externalId: r.tx.externalId };
    if (r.status === 'matched') L.reconcile(r.matchEntryId!, ref);
    if (r.status !== 'new') continue;
    const s = r.suggestion;
    if (s.kind === 'transfer') {
      const out = r.tx.amount.isNegative();
      L.execute({ type: 'transfer', fromAccountId: out ? accountId : s.otherAccountId!, toAccountId: out ? s.otherAccountId! : accountId, amount: r.tx.amount.abs(), date: r.tx.date, description: r.tx.description, externalRef: ref }, { idempotencyKey: `imp:${accountId}:${r.tx.externalId}` });
    } else if (s.kind === 'expense') {
      L.execute({ type: 'expense', accountId, date: r.tx.date, description: r.tx.description, paymentMethod: 'other', splits: [{ categoryId: s.categoryId!, amount: r.tx.amount.abs() }], externalRef: ref }, { idempotencyKey: `imp:${accountId}:${r.tx.externalId}` });
    } else {
      L.execute({ type: 'income', accountId, date: r.tx.date, description: r.tx.description, splits: [{ categoryId: s.categoryId!, amount: r.tx.amount }], externalRef: ref }, { idempotencyKey: `imp:${accountId}:${r.tx.externalId}` });
    }
  }
}

describe('conciliação e importação', () => {
  test('concilia o que já foi lançado, sugere categoria e transferência para o resto', () => {
    const { L, nu, po, del, out } = setup();
    const rows = planImport(L, nu.id, parseOfx(OFX_SGML));
    assert.deepEqual(rows.map((r) => r.status), ['matched', 'matched', 'new', 'new', 'matched', 'new']);
    assert.equal(rows[2].suggestion.categoryId, out.id, 'farmácia sem categoria própria cai em Outros');
    assert.equal(rows[3].suggestion.categoryId, del.id, 'iFood → Delivery');
    assert.equal(rows[5].suggestion.kind, 'transfer');
    assert.equal(rows[5].suggestion.otherAccountId, po.id);
  });

  test('importar aplica pelo motor, o saldo bate com o banco, e reimportar não duplica', () => {
    const { L, nu } = setup();
    const st = parseOfx(OFX_SGML);
    apply(L, nu.id, planImport(L, nu.id, st));
    // 3200 - 37,80 + 6500 - 64,30 - 48,90 - 1000 - 250 = 8299,00
    assert.equal(L.balance(nu.id).toDecimalString(), '8299.00');
    const count = L.listEntries().length;
    const again = planImport(L, nu.id, st);
    assert.ok(again.every((r) => r.status === 'imported'), 'segunda importação reconhece tudo');
    apply(L, nu.id, again);
    assert.equal(L.listEntries().length, count);
    assert.ok(L.trialBalance().isZero());
  });

  test('o motor recusa a mesma linha do extrato duas vezes, mesmo com outra chave de idempotência', () => {
    const { L, nu, out } = setup();
    const ref = { accountId: nu.id, externalId: 'Z1' };
    const cmd = { type: 'expense' as const, accountId: nu.id, date: date('2026-11-20'), description: 'x', paymentMethod: 'other' as const, splits: [{ categoryId: out.id, amount: R('5') }], externalRef: ref };
    L.execute(cmd, { idempotencyKey: 'a' });
    assert.throws(() => L.execute(cmd, { idempotencyKey: 'b' }), (e: DomainError) => e.code === 'DUPLICATE_IMPORT');
    const manual = L.listEntries().find((e) => e.description === 'Uber centro')!;
    assert.throws(() => L.reconcile(manual.id, ref), (e: DomainError) => e.code === 'DUPLICATE_IMPORT');
    L.reconcile(manual.id, { accountId: nu.id, externalId: 'Z2' });
    assert.throws(() => L.reconcile(manual.id, { accountId: nu.id, externalId: 'Z3' }), (e: DomainError) => e.code === 'ALREADY_RECONCILED');
  });

  test('referência externa precisa ser da conta movimentada', () => {
    const { L, nu, po, out } = setup();
    assert.throws(() => L.execute({ type: 'expense', accountId: nu.id, date: date('2026-11-20'), description: 'x', paymentMethod: 'other', splits: [{ categoryId: out.id, amount: R('5') }], externalRef: { accountId: po.id, externalId: 'q' } }, { idempotencyKey: 'q' }),
      (e: DomainError) => e.code === 'EXTERNAL_ACCOUNT');
  });

  test('corrigir um lançamento importado mantém o vínculo com o extrato', () => {
    const { L, nu, out } = setup();
    const ref = { accountId: nu.id, externalId: 'C1' };
    const r = L.execute({ type: 'expense', accountId: nu.id, date: date('2026-11-20'), description: 'x', paymentMethod: 'other', splits: [{ categoryId: out.id, amount: R('5') }], externalRef: ref }, { idempotencyKey: 'c1' });
    const fix = L.execute({ type: 'correction', entryId: r.entries[0].id, reason: 'categoria', replacement: { type: 'expense', accountId: nu.id, date: date('2026-11-20'), description: 'x', paymentMethod: 'other', splits: [{ categoryId: out.id, amount: R('5') }] } }, { idempotencyKey: 'c2' });
    assert.equal(L.entryForExternal(ref), fix.entries[1].id);
    assert.deepEqual(fix.entries[1].externalRef, ref);
  });

  test('linhas anteriores ao saldo inicial ficam bloqueadas; conta nova não concilia nada', () => {
    const { L, nu } = setup();
    const old = parseCsv('Data,Valor,Identificador,Descrição\n15/09/2026,-10.00,z1,Antiga\n04/11/2026,-37.80,z2,Uber\n');
    assert.deepEqual(planImport(L, nu.id, old).map((r) => r.status), ['blocked', 'matched']);
    assert.deepEqual(planImport(L, null, old).map((r) => r.status), ['new', 'new']);
  });

  test('conta nova a partir do extrato: saldo inicial implícito faz o saldo bater', () => {
    const st = parseOfx(OFX_SGML);
    const op = impliedOpening(st)!;
    assert.equal(op.date, '2026-11-02');
    const L = new FinancialLedger();
    const acc = L.openAccount({ name: 'Nubank', type: 'checking' });
    const po = L.openAccount({ name: 'Poupança', type: 'savings' });
    L.createCategory({ name: 'Outros', kind: 'expense' });
    L.createCategory({ name: 'Outras receitas', kind: 'income' });
    void po;
    L.execute({ type: 'opening_balance', accountId: acc.id, amount: op.amount, date: op.date }, { idempotencyKey: 'op' });
    apply(L, acc.id, planImport(L, acc.id, st));
    assert.ok(L.balance(acc.id, st.ledgerBalance!.date).equals(st.ledgerBalance!.amount));
  });
});
