# Finanças — núcleo do motor financeiro

Sistema de controle financeiro pessoal. Este repositório contém o **marco M1**
do plano: o motor financeiro em partidas dobradas e o schema Postgres com as
regras de integridade. Ainda **não há API, interface nem autenticação**.

## O que está pronto

| Item | Onde | Testado |
| --- | --- | --- |
| Tipo `Money` exato (BigInt em centavos, sem float), rateio de parcelas com diferença na 1ª | `packages/domain/src/money.ts` | sim |
| Datas financeiras sem fuso, competência, fim de mês, próximo dia útil | `packages/domain/src/dates.ts` | sim |
| Regras de lançamento: saldo inicial, receita, despesa (Pix, débito, dinheiro, boleto, TED), transferência, estorno total/parcial, correção | `packages/domain/src/engine.ts` | sim |
| Serviço do razão: validação, idempotência, imutabilidade, auditoria, categorias com 2 níveis e arquivamento | `packages/domain/src/ledger.ts` | sim |
| Consultas: saldo real por conta e data, consolidado, disponível, resultado por competência e por caixa, gasto por categoria sem dupla contagem, patrimônio líquido, saldo diário real | `packages/domain/src/ledger.ts` | sim |
| Schema Postgres: balanceamento verificado no fim da transação, imutabilidade, idempotência, limite de estorno, hierarquia de categorias, controle de versão, RLS por household | `db/migrations/001_core.sql` | sim, em Postgres 16 real |

## Regras garantidas pelo banco (não só pelo código)

- Lançamento com linhas que não somam zero, ou com menos de duas linhas, é recusado no COMMIT.
- `journal_entry`, `journal_line`, `financial_event` e `audit_log` não aceitam UPDATE nem DELETE.
- Mesma chave de idempotência no mesmo household é recusada.
- Estornos acumulados não podem passar do valor original; estorno de estorno é recusado.
- Categoria usada não pode ser apagada; no máximo dois níveis; subcategoria com o mesmo tipo do pai.
- Categoria de receita só em linha de receita, de despesa só em linha de despesa.
- Atualização de conta, categoria ou preferência exige `version = versão lida + 1`.
- Com o usuário da aplicação, cada household só enxerga e grava os próprios dados.

## Como rodar

Requer Node 22+ e `tsx` (`npm i -D tsx`). Para os testes de banco, um Postgres 16
acessível por `psql` (variáveis `PGHOST`, `PGPORT`, `PGUSER`; padrão `/tmp:5433`, `postgres`).

```bash
npm test          # 30 testes do motor, incluindo 300 históricos aleatórios
npm run test:db   # 10 testes contra Postgres real
npm run typecheck
```

## Decisões aplicadas no código

- Estorno devolve o consumo no **mês do estorno**; correção refaz o **mês original**.
- Saldo inicial não se estorna (será ajustado por comando próprio).
- Poupança fica fora do "saldo disponível" por padrão; ajustável por conta.
- Transferência para conta fora da visão consolidada muda o consolidado, mas não o patrimônio.

## Próximos passos (precisam de instalação de pacotes)

1. Repositório Postgres implementando a mesma interface do razão em memória (driver `pg`).
2. API Fastify com autenticação Supabase (JWT + MFA) e `SET LOCAL app.household_id` por transação.
3. M2: telas de contas, categorias e diário (React + Vite, PWA).
4. M3: fluxos previstos, recorrências, saldo projetado e calendário.
