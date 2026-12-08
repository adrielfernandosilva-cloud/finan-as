/** Categorias: criar, editar, arquivar e reativar sem mexer no histórico. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, FinancialLedger, Money, date } from '../src/index.ts';

const R = (s: string) => Money.parse(s);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof DomainError) return e.code; throw e; } assert.fail('esperava erro'); };
let n = 0;
const key = () => `k${++n}`;

function setup() {
  const L = new FinancialLedger();
  const nu = L.openAccount({ name: 'Nubank', type: 'checking' });
  L.execute({ type: 'opening_balance', accountId: nu.id, amount: R('1000'), date: date('2026-11-01') }, { idempotencyKey: key() });
  const pet = L.createCategory({ name: 'Pet', kind: 'expense', color: '#E8590C' });
  const racao = L.createCategory({ name: 'Ração', kind: 'expense', parentId: pet.id });
  return { L, nu, pet, racao };
}
const spend = (L: FinancialLedger, accountId: string, categoryId: string, v = '50') =>
  L.execute({ type: 'expense', accountId, date: date('2026-11-10'), description: 'x', paymentMethod: 'pix', splits: [{ categoryId, amount: R(v) }] }, { idempotencyKey: key() });

test('cria com cor normalizada e valida nome e cor', () => {
  const { L, pet } = setup();
  assert.equal(pet.color, '#e8590c');
  assert.equal(L.createCategory({ name: '  Viagem   de  férias ', kind: 'expense' }).name, 'Viagem de férias');
  assert.equal(code(() => L.createCategory({ name: '   ', kind: 'expense' })), 'CATEGORY_NAME');
  assert.equal(code(() => L.createCategory({ name: 'x'.repeat(61), kind: 'expense' })), 'CATEGORY_NAME');
  assert.equal(code(() => L.createCategory({ name: 'Cor', kind: 'expense', color: 'vermelho' })), 'CATEGORY_COLOR');
});

test('nome repetido entre irmãs do mesmo tipo é recusado; em outro lugar pode', () => {
  const { L, pet } = setup();
  assert.equal(code(() => L.createCategory({ name: 'pet', kind: 'expense' })), 'CATEGORY_DUPLICATE');
  assert.equal(code(() => L.createCategory({ name: 'RAÇÃO', kind: 'expense', parentId: pet.id })), 'CATEGORY_DUPLICATE');
  L.createCategory({ name: 'Pet', kind: 'income' }); // receita com mesmo nome: ok
  const casa = L.createCategory({ name: 'Casa', kind: 'expense' });
  L.createCategory({ name: 'Ração', kind: 'expense', parentId: casa.id }); // outra principal: ok
  const other = L.createCategory({ name: 'Bichos', kind: 'expense' });
  assert.equal(code(() => L.updateCategory(other.id, { name: 'Pet' })), 'CATEGORY_DUPLICATE');
});

test('renomear, mudar cor e mover não alteram os lançamentos nem os totais', () => {
  const { L, nu, pet, racao } = setup();
  spend(L, nu.id, racao.id, '80');
  const before = L.spendingByCategory(L.listEntries()[1].competence).get(pet.id)!.total;
  const casa = L.createCategory({ name: 'Casa', kind: 'expense' });
  L.updateCategory(pet.id, { name: 'Animais', color: '#2b8a3e' });
  L.updateCategory(racao.id, { parentId: casa.id });
  const sp = L.spendingByCategory(L.listEntries()[1].competence);
  assert.equal(L.listCategories().find((c) => c.id === pet.id)!.name, 'Animais');
  assert.equal(sp.get(casa.id)!.total.toString(), before.toString());
  assert.equal(sp.get(pet.id), undefined);
  L.updateCategory(pet.id, { color: null });
  assert.equal(L.listCategories().find((c) => c.id === pet.id)!.color, undefined);
  assert.ok(L.trialBalance().isZero());
});

test('tipo só muda se a categoria nunca foi usada e não tem subcategorias', () => {
  const { L, nu, pet, racao } = setup();
  assert.equal(code(() => L.updateCategory(pet.id, { kind: 'income' })), 'CATEGORY_KIND');
  const solta = L.createCategory({ name: 'Freela', kind: 'expense' });
  L.updateCategory(solta.id, { kind: 'income' });
  assert.equal(L.listCategories().find((c) => c.id === solta.id)!.kind, 'income');
  spend(L, nu.id, racao.id);
  assert.equal(code(() => L.updateCategory(racao.id, { kind: 'income', parentId: null })), 'CATEGORY_IN_USE');
  const sub = L.createCategory({ name: 'Banho', kind: 'expense', parentId: pet.id });
  assert.equal(code(() => L.updateCategory(sub.id, { kind: 'income' })), 'CATEGORY_KIND'); // diferente da principal
});

test('excluir: sem uso some; com uso ou subcategorias arquiva em cascata; reativar', () => {
  const { L, nu, pet, racao } = setup();
  const vazia = L.createCategory({ name: 'Vazia', kind: 'expense' });
  assert.equal(L.deleteCategory(vazia.id), 'deleted');
  assert.equal(L.listCategories().some((c) => c.id === vazia.id), false);

  spend(L, nu.id, racao.id);
  assert.equal(L.categoryUseCount(racao.id), 1);
  assert.equal(L.deleteCategory(pet.id), 'archived');
  assert.ok(L.listCategories().filter((c) => c.id === pet.id || c.id === racao.id).every((c) => c.archived));
  assert.equal(code(() => spend(L, nu.id, racao.id)), 'CATEGORY_ARCHIVED');
  assert.equal(code(() => L.createCategory({ name: 'Nova', kind: 'expense', parentId: pet.id })), 'CATEGORY_ARCHIVED');
  // histórico preservado
  assert.equal(L.spendingByCategory(L.listEntries()[1].competence).get(pet.id)!.total.toString(), R('50').toString());

  assert.equal(code(() => L.restoreCategory(racao.id)), 'CATEGORY_ARCHIVED');
  // nome ocupado por outra ativa impede reativar
  const clone = L.createCategory({ name: 'Pet', kind: 'expense' });
  assert.equal(code(() => L.restoreCategory(pet.id)), 'CATEGORY_DUPLICATE');
  L.updateCategory(clone.id, { name: 'Pet 2' });
  L.restoreCategory(pet.id);
  L.restoreCategory(racao.id);
  spend(L, nu.id, racao.id);
  assert.equal(L.categoryUseCount(racao.id), 2);
  assert.ok(L.audit.some((a) => a.action === 'restore' && a.entityId === racao.id));
});

test('importação não sugere categoria arquivada (e não quebra por causa dela)', async () => {
  const { planImport } = await import('../src/index.ts');
  const { L, nu, racao, pet } = setup();
  L.createCategory({ name: 'Outros', kind: 'expense' });
  L.execute({ type: 'expense', accountId: nu.id, date: date('2026-11-10'), description: 'Petz ração', paymentMethod: 'pix', splits: [{ categoryId: racao.id, amount: R('50') }] }, { idempotencyKey: key() });
  L.deleteCategory(pet.id);
  const rows = planImport(L, null, { transactions: [{ date: date('2026-11-20'), amount: R('-60'), description: 'Petz ração', externalId: 'x1' }] } as never);
  assert.equal(rows[0].status, 'new');
  assert.notEqual(rows[0].suggestion.categoryId, racao.id);
  assert.equal(L.listCategories().find((c) => c.id === rows[0].suggestion.categoryId)!.archived, false);
});
