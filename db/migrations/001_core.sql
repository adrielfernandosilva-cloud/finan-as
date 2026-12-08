-- =====================================================================
-- 001_core: núcleo do razão financeiro
-- Regras que NÃO podem depender só do código da aplicação ficam aqui:
--   * todo lançamento soma zero (verificado ao fim da transação)
--   * lançamentos e auditoria são imutáveis (só inserção)
--   * nada cruza households (FKs compostas)
--   * idempotência por chave única
--   * estornos nunca excedem o original
--   * categorias usadas não são apagadas fisicamente
-- =====================================================================

BEGIN;

CREATE TABLE household (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  currency    char(3) NOT NULL DEFAULT 'BRL',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_user (
  id            uuid PRIMARY KEY,               -- mesmo id do provedor de autenticação
  household_id  uuid NOT NULL REFERENCES household(id),
  email         text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_settings (
  user_id                 uuid PRIMARY KEY REFERENCES app_user(id),
  date_format             text NOT NULL DEFAULT 'DD/MM/YYYY',
  installment_budget_policy text NOT NULL DEFAULT 'purchase_month'
    CHECK (installment_budget_policy IN ('purchase_month', 'per_installment')),
  reversal_budget_policy  text NOT NULL DEFAULT 'reversal_month'
    CHECK (reversal_budget_policy IN ('reversal_month', 'original_month')),
  due_date_rule           text NOT NULL DEFAULT 'next_business_day'
    CHECK (due_date_rule IN ('next_business_day', 'nominal')),
  version                 integer NOT NULL DEFAULT 1,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- Plano de contas interno
-- ---------------------------------------------------------------------
CREATE TABLE ledger_account (
  id            uuid NOT NULL,
  household_id  uuid NOT NULL REFERENCES household(id),
  kind          text NOT NULL CHECK (kind IN ('asset', 'liability', 'equity', 'income', 'expense')),
  name          text NOT NULL,
  system        text CHECK (system IN ('opening_equity', 'income', 'expense', 'unrealized_gain')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX ledger_account_system_uq ON ledger_account (household_id, system) WHERE system IS NOT NULL;

CREATE TABLE institution (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  name          text NOT NULL,
  UNIQUE (household_id, id)
);

CREATE TABLE financial_account (
  id                       uuid PRIMARY KEY,
  household_id             uuid NOT NULL REFERENCES household(id),
  ledger_account_id        uuid NOT NULL UNIQUE,
  institution_id           uuid,
  name                     text NOT NULL CHECK (length(trim(name)) > 0),
  type                     text NOT NULL CHECK (type IN ('checking', 'savings', 'cash', 'digital_wallet', 'other')),
  currency                 char(3) NOT NULL DEFAULT 'BRL',
  include_in_consolidated  boolean NOT NULL DEFAULT true,
  counts_as_available      boolean NOT NULL,
  active                   boolean NOT NULL DEFAULT true,
  version                  integer NOT NULL DEFAULT 1,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, ledger_account_id) REFERENCES ledger_account (household_id, id),
  FOREIGN KEY (household_id, institution_id) REFERENCES institution (household_id, id)
);

CREATE TABLE category (
  id            uuid NOT NULL PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  parent_id     uuid,
  kind          text NOT NULL CHECK (kind IN ('income', 'expense')),
  name          text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  color         text CHECK (color ~ '^#[0-9a-f]{6}$'),
  archived      boolean NOT NULL DEFAULT false,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (parent_id IS DISTINCT FROM id),
  FOREIGN KEY (household_id, parent_id) REFERENCES category (household_id, id) ON DELETE RESTRICT
);

-- Nome único entre irmãs ativas do mesmo tipo (ignora maiúsculas).
CREATE UNIQUE INDEX category_unique_name ON category
  (household_id, kind, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(trim(name)))
  WHERE NOT archived;

-- Categoria usada em lançamentos não muda de tipo.
CREATE FUNCTION category_kind_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> OLD.kind AND (
       EXISTS (SELECT 1 FROM journal_line l WHERE l.category_id = NEW.id)
    OR EXISTS (SELECT 1 FROM category c WHERE c.parent_id = NEW.id)) THEN
    RAISE EXCEPTION 'CATEGORY_IN_USE: categoria usada não pode mudar de tipo';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER category_kind BEFORE UPDATE OF kind ON category
  FOR EACH ROW EXECUTE FUNCTION category_kind_lock();

-- No máximo dois níveis e mesmo tipo do pai.
CREATE FUNCTION category_hierarchy_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p category;
BEGIN
  IF NEW.parent_id IS NOT NULL THEN
    SELECT * INTO p FROM category WHERE id = NEW.parent_id;
    IF p.parent_id IS NOT NULL THEN
      RAISE EXCEPTION 'CATEGORY_DEPTH: apenas dois níveis' USING ERRCODE = 'check_violation';
    END IF;
    IF p.kind <> NEW.kind THEN
      RAISE EXCEPTION 'CATEGORY_KIND: subcategoria com tipo diferente do pai' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM category c WHERE c.parent_id = NEW.id) THEN
      RAISE EXCEPTION 'CATEGORY_DEPTH: categoria com filhas não pode virar subcategoria' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER category_hierarchy BEFORE INSERT OR UPDATE ON category
  FOR EACH ROW EXECUTE FUNCTION category_hierarchy_check();

-- ---------------------------------------------------------------------
-- Eventos e lançamentos
-- ---------------------------------------------------------------------
CREATE TABLE financial_event (
  id               uuid PRIMARY KEY,
  household_id     uuid NOT NULL REFERENCES household(id),
  type             text NOT NULL CHECK (type IN ('opening_balance', 'income', 'expense', 'transfer', 'reversal', 'correction', 'card_purchase', 'card_payment', 'void')),
  description      text NOT NULL,
  notes            text,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  created_by       uuid REFERENCES app_user(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  UNIQUE (household_id, idempotency_key)               -- duplicidade bloqueada no banco
);

CREATE TABLE journal_entry (
  id                 uuid PRIMARY KEY,
  household_id       uuid NOT NULL REFERENCES household(id),
  event_id           uuid NOT NULL,
  operation_date     date NOT NULL,
  competence         date NOT NULL CHECK (extract(day FROM competence) = 1),
  settlement_date    date NOT NULL,
  description        text NOT NULL,
  reverses_entry_id  uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, event_id) REFERENCES financial_event (household_id, id),
  FOREIGN KEY (household_id, reverses_entry_id) REFERENCES journal_entry (household_id, id),
  CHECK (reverses_entry_id IS DISTINCT FROM id)
);
CREATE INDEX journal_entry_settlement_idx ON journal_entry (household_id, settlement_date);
CREATE INDEX journal_entry_competence_idx ON journal_entry (household_id, competence);
CREATE INDEX journal_entry_reverses_idx ON journal_entry (reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;

CREATE TABLE journal_line (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id       uuid NOT NULL,
  entry_id           uuid NOT NULL,
  ledger_account_id  uuid NOT NULL,
  category_id        uuid,
  amount             numeric(18,2) NOT NULL CHECK (amount <> 0),   -- débito > 0, crédito < 0
  currency           char(3) NOT NULL DEFAULT 'BRL',
  FOREIGN KEY (household_id, entry_id) REFERENCES journal_entry (household_id, id),
  FOREIGN KEY (household_id, ledger_account_id) REFERENCES ledger_account (household_id, id),
  FOREIGN KEY (household_id, category_id) REFERENCES category (household_id, id) ON DELETE RESTRICT
);
CREATE INDEX journal_line_entry_idx ON journal_line (entry_id);
CREATE INDEX journal_line_ledger_idx ON journal_line (ledger_account_id);
CREATE INDEX journal_line_category_idx ON journal_line (category_id) WHERE category_id IS NOT NULL;

-- Categoria só em linhas de receita/despesa, e do tipo certo.
CREATE FUNCTION journal_line_category_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE lk text; ck text;
BEGIN
  SELECT kind INTO lk FROM ledger_account WHERE id = NEW.ledger_account_id;
  IF NEW.category_id IS NULL THEN RETURN NEW; END IF;
  SELECT kind INTO ck FROM category WHERE id = NEW.category_id;
  IF lk NOT IN ('income', 'expense') OR lk <> ck THEN
    RAISE EXCEPTION 'CATEGORY_KIND: categoria % incompatível com conta %', ck, lk USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_line_category BEFORE INSERT ON journal_line
  FOR EACH ROW EXECUTE FUNCTION journal_line_category_check();

-- Balanceamento e limite de estorno, verificados ao fim da transação (DEFERRABLE),
-- depois que todas as linhas do lançamento foram inseridas.
CREATE FUNCTION journal_entry_integrity_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  eid uuid := COALESCE(to_jsonb(NEW)->>'entry_id', to_jsonb(NEW)->>'id')::uuid;
  total numeric; n integer; rev uuid; orig_debit numeric; reversed_debit numeric;
BEGIN
  SELECT COALESCE(sum(amount), 0), count(*) INTO total, n FROM journal_line WHERE entry_id = eid;
  IF n < 2 THEN
    RAISE EXCEPTION 'UNBALANCED: lançamento % com % linha(s)', eid, n USING ERRCODE = 'check_violation';
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'UNBALANCED: lançamento % soma %', eid, total USING ERRCODE = 'check_violation';
  END IF;

  SELECT reverses_entry_id INTO rev FROM journal_entry WHERE id = eid;
  IF rev IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM journal_entry WHERE id = rev AND reverses_entry_id IS NOT NULL) THEN
      RAISE EXCEPTION 'REVERSE_REVERSAL: estorno de estorno' USING ERRCODE = 'check_violation';
    END IF;
    SELECT sum(amount) INTO orig_debit FROM journal_line WHERE entry_id = rev AND amount > 0;
    SELECT COALESCE(sum(l.amount), 0) INTO reversed_debit
      FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
      WHERE e.reverses_entry_id = rev AND l.amount < 0;
    IF -reversed_debit > orig_debit THEN
      RAISE EXCEPTION 'REVERSAL_EXCEEDS: estornos (%) excedem o original (%)', -reversed_debit, orig_debit
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_line_balanced
  AFTER INSERT ON journal_line DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_integrity_check();
CREATE CONSTRAINT TRIGGER journal_entry_has_lines
  AFTER INSERT ON journal_entry DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_integrity_check();

-- ---------------------------------------------------------------------
-- Extratos: cada linha do banco liga-se a no máximo um lançamento, e cada
-- lançamento a no máximo uma linha por conta. Vale para importados e conciliados.
-- ---------------------------------------------------------------------
CREATE TABLE statement_link (
  household_id  uuid NOT NULL REFERENCES household(id),
  account_id    uuid NOT NULL,
  external_id   text NOT NULL CHECK (length(trim(external_id)) > 0),
  entry_id      uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('imported', 'reconciled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, account_id, external_id),
  UNIQUE (entry_id, account_id),
  FOREIGN KEY (household_id, account_id) REFERENCES financial_account (household_id, id),
  FOREIGN KEY (household_id, entry_id) REFERENCES journal_entry (household_id, id)
);

-- O lançamento ligado precisa movimentar a conta do extrato.
CREATE FUNCTION statement_link_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_line l JOIN financial_account a ON a.ledger_account_id = l.ledger_account_id
                  WHERE l.entry_id = NEW.entry_id AND a.id = NEW.account_id) THEN
    RAISE EXCEPTION 'EXTERNAL_ACCOUNT: lançamento não movimenta a conta do extrato' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER statement_link_account AFTER INSERT ON statement_link
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION statement_link_check();

-- ---------------------------------------------------------------------
-- Auditoria e apoio
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES household(id),
  at            timestamptz NOT NULL DEFAULT now(),
  actor         text NOT NULL,
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_id     uuid NOT NULL,
  before        jsonb,
  after         jsonb
);
CREATE INDEX audit_log_entity_idx ON audit_log (household_id, entity, entity_id);

CREATE TABLE holiday (
  day    date PRIMARY KEY,
  name   text NOT NULL,
  scope  text NOT NULL DEFAULT 'national'
);

-- Imutabilidade: lançamentos confirmados e auditoria só aceitam inserção.
-- Correções são feitas com lançamento de reversão + novo lançamento.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE: % não aceita %', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER journal_entry_immutable BEFORE UPDATE OR DELETE ON journal_entry FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER journal_line_immutable  BEFORE UPDATE OR DELETE ON journal_line  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER financial_event_immutable BEFORE UPDATE OR DELETE ON financial_event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_log_immutable     BEFORE UPDATE OR DELETE ON audit_log     FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Controle otimista de versão: atualização precisa trazer version = versão lida + 1.
CREATE FUNCTION bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'VERSION_CONFLICT: % % esperado versão %, recebido %',
      TG_TABLE_NAME, OLD.id, OLD.version + 1, NEW.version USING ERRCODE = 'serialization_failure';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER financial_account_version BEFORE UPDATE ON financial_account FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER category_version          BEFORE UPDATE ON category          FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER user_settings_version     BEFORE UPDATE ON user_settings     FOR EACH ROW EXECUTE FUNCTION bump_version();

-- ---------------------------------------------------------------------
-- Cartões de crédito
-- A fatura é identificada pelo mês em que fecha (invoice_month = dia 1 desse mês).
-- Valores das faturas são derivados destas tabelas; nada de total gravado à parte.
-- ---------------------------------------------------------------------
CREATE TABLE credit_card (
  id                  uuid PRIMARY KEY,
  household_id        uuid NOT NULL REFERENCES household(id),
  ledger_account_id   uuid NOT NULL UNIQUE,
  payment_account_id  uuid NOT NULL,
  name                text NOT NULL CHECK (length(trim(name)) > 0),
  credit_limit        numeric(18,2) NOT NULL CHECK (credit_limit > 0),
  closing_day         smallint NOT NULL CHECK (closing_day BETWEEN 1 AND 31),
  due_day             smallint NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  active              boolean NOT NULL DEFAULT true,
  version             integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, id),
  CHECK (closing_day <> due_day),
  FOREIGN KEY (household_id, ledger_account_id) REFERENCES ledger_account (household_id, id),
  FOREIGN KEY (household_id, payment_account_id) REFERENCES financial_account (household_id, id)
);
CREATE TRIGGER credit_card_version BEFORE UPDATE ON credit_card FOR EACH ROW EXECUTE FUNCTION bump_version();

-- Toda compra no cartão tem um plano (à vista = 1 parcela). id = lançamento da compra.
CREATE TABLE installment_plan (
  id             uuid PRIMARY KEY,
  household_id   uuid NOT NULL,
  card_id        uuid NOT NULL,
  description    text NOT NULL,
  purchase_date  date NOT NULL,
  total          numeric(18,2) NOT NULL CHECK (total > 0),
  installments   smallint NOT NULL CHECK (installments BETWEEN 1 AND 48),
  visible_from   date NOT NULL,                 -- desde quando a compra é conhecida (edições)
  CHECK (visible_from >= purchase_date),
  FOREIGN KEY (household_id, id) REFERENCES journal_entry (household_id, id),
  FOREIGN KEY (household_id, card_id) REFERENCES credit_card (household_id, id)
);

CREATE TABLE installment (
  plan_id        uuid NOT NULL REFERENCES installment_plan(id),
  number         smallint NOT NULL CHECK (number >= 1),
  amount         numeric(18,2) NOT NULL CHECK (amount > 0),
  invoice_month  date NOT NULL CHECK (extract(day FROM invoice_month) = 1),
  removed        boolean NOT NULL DEFAULT false,
  removed_on     date,
  CHECK (removed = (removed_on IS NOT NULL)),
  PRIMARY KEY (plan_id, number)
);
CREATE INDEX installment_month_idx ON installment (invoice_month);

-- Parcelas somam o total, uma por número, e a compra credita o cartão pelo total.
CREATE FUNCTION installment_plan_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid uuid := COALESCE(to_jsonb(NEW)->>'plan_id', to_jsonb(NEW)->>'id')::uuid;
        p installment_plan; s numeric; c integer; mx integer; card_credit numeric;
BEGIN
  SELECT * INTO p FROM installment_plan WHERE id = pid;
  SELECT COALESCE(sum(amount), 0), count(*), COALESCE(max(number), 0) INTO s, c, mx FROM installment WHERE plan_id = pid;
  IF s <> p.total OR c <> p.installments OR mx <> p.installments THEN
    RAISE EXCEPTION 'INSTALLMENTS: parcelas (% em %) não fecham com a compra (% em %)', s, c, p.total, p.installments USING ERRCODE = 'check_violation';
  END IF;
  SELECT -COALESCE(sum(l.amount), 0) INTO card_credit FROM journal_line l JOIN credit_card cc ON cc.ledger_account_id = l.ledger_account_id
   WHERE l.entry_id = pid AND cc.id = p.card_id;
  IF card_credit <> p.total THEN
    RAISE EXCEPTION 'INSTALLMENTS: a compra lança % no cartão, o plano diz %', card_credit, p.total USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER installment_plan_sum AFTER INSERT ON installment_plan DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION installment_plan_check();
CREATE CONSTRAINT TRIGGER installment_sum AFTER INSERT OR UPDATE ON installment DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION installment_plan_check();

-- Parcela só muda de "ativa" para "retirada" (exclusão/edição da compra); nada mais se altera.
CREATE FUNCTION installment_update_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.plan_id <> OLD.plan_id OR NEW.number <> OLD.number OR NEW.amount <> OLD.amount
     OR NEW.invoice_month <> OLD.invoice_month OR (OLD.removed AND NOT NEW.removed)
     OR (OLD.removed_on IS NOT NULL AND NEW.removed_on IS DISTINCT FROM OLD.removed_on) THEN
    RAISE EXCEPTION 'IMMUTABLE: parcela só pode ser retirada' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER installment_update BEFORE UPDATE ON installment FOR EACH ROW EXECUTE FUNCTION installment_update_check();
CREATE TRIGGER installment_no_delete BEFORE DELETE ON installment FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER installment_plan_immutable BEFORE UPDATE OR DELETE ON installment_plan FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE card_invoice_credit (
  entry_id       uuid NOT NULL,
  household_id   uuid NOT NULL,
  card_id        uuid NOT NULL,
  invoice_month  date NOT NULL CHECK (extract(day FROM invoice_month) = 1),
  amount         numeric(18,2) NOT NULL CHECK (amount < 0),
  description    text NOT NULL,
  credited_on    date NOT NULL,
  PRIMARY KEY (entry_id, card_id),
  FOREIGN KEY (household_id, entry_id) REFERENCES journal_entry (household_id, id),
  FOREIGN KEY (household_id, card_id) REFERENCES credit_card (household_id, id)
);
CREATE TRIGGER card_invoice_credit_immutable BEFORE UPDATE OR DELETE ON card_invoice_credit FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE card_payment (
  entry_id       uuid PRIMARY KEY,
  household_id   uuid NOT NULL,
  card_id        uuid NOT NULL,
  account_id     uuid NOT NULL,
  invoice_month  date NOT NULL CHECK (extract(day FROM invoice_month) = 1),
  amount         numeric(18,2) NOT NULL CHECK (amount > 0),
  paid_on        date NOT NULL,
  FOREIGN KEY (household_id, entry_id) REFERENCES journal_entry (household_id, id),
  FOREIGN KEY (household_id, card_id) REFERENCES credit_card (household_id, id),
  FOREIGN KEY (household_id, account_id) REFERENCES financial_account (household_id, id)
);
CREATE TRIGGER card_payment_immutable BEFORE UPDATE OR DELETE ON card_payment FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- O pagamento debita o cartão e credita a conta pelo mesmo valor.
CREATE FUNCTION card_payment_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE on_card numeric; on_acc numeric;
BEGIN
  SELECT COALESCE(sum(l.amount), 0) INTO on_card FROM journal_line l JOIN credit_card c ON c.ledger_account_id = l.ledger_account_id WHERE l.entry_id = NEW.entry_id AND c.id = NEW.card_id;
  SELECT -COALESCE(sum(l.amount), 0) INTO on_acc FROM journal_line l JOIN financial_account a ON a.ledger_account_id = l.ledger_account_id WHERE l.entry_id = NEW.entry_id AND a.id = NEW.account_id;
  IF on_card <> NEW.amount OR on_acc <> NEW.amount THEN
    RAISE EXCEPTION 'CARD_PAYMENT: lançamento não corresponde ao pagamento de %', NEW.amount USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER card_payment_entry AFTER INSERT ON card_payment DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION card_payment_check();

-- ---------------------------------------------------------------------
-- Metas: separam parte do saldo de uma conta, sem mover dinheiro.
-- O total separado numa conta nunca passa do saldo dela; meta nunca fica negativa.
-- ---------------------------------------------------------------------
CREATE TABLE financial_goal (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  account_id    uuid NOT NULL,
  name          text NOT NULL CHECK (length(trim(name)) > 0),
  icon          text NOT NULL DEFAULT 'outro',
  target        numeric(18,2) NOT NULL CHECK (target > 0),
  deadline      date,
  created_on    date NOT NULL,
  archived      boolean NOT NULL DEFAULT false,
  version       integer NOT NULL DEFAULT 1,
  UNIQUE (household_id, id),
  CHECK (deadline IS NULL OR deadline > created_on),
  FOREIGN KEY (household_id, account_id) REFERENCES financial_account (household_id, id)
);
CREATE TRIGGER financial_goal_version BEFORE UPDATE ON financial_goal FOR EACH ROW EXECUTE FUNCTION bump_version();

CREATE TABLE goal_movement (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL,
  goal_id       uuid NOT NULL,
  amount        numeric(18,2) NOT NULL CHECK (amount <> 0),
  moved_on      date NOT NULL,
  note          text,
  FOREIGN KEY (household_id, goal_id) REFERENCES financial_goal (household_id, id)
);
CREATE TRIGGER goal_movement_immutable BEFORE UPDATE OR DELETE ON goal_movement FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION goal_funds_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acc uuid; saved numeric; allocated numeric; bal numeric;
BEGIN
  SELECT account_id INTO acc FROM financial_goal WHERE id = NEW.goal_id;
  SELECT COALESCE(sum(amount), 0) INTO saved FROM goal_movement WHERE goal_id = NEW.goal_id;
  IF saved < 0 THEN
    RAISE EXCEPTION 'GOAL_WITHDRAW: retirada maior que o guardado na meta' USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(sum(m.amount), 0) INTO allocated FROM goal_movement m JOIN financial_goal g ON g.id = m.goal_id WHERE g.account_id = acc;
  SELECT COALESCE(sum(l.amount), 0) INTO bal FROM journal_line l JOIN financial_account a ON a.ledger_account_id = l.ledger_account_id WHERE a.id = acc;
  IF NEW.amount > 0 AND allocated > bal THEN
    RAISE EXCEPTION 'GOAL_NO_FUNDS: metas somam % numa conta com saldo %', allocated, bal USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER goal_funds AFTER INSERT ON goal_movement DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION goal_funds_check();

-- ---------------------------------------------------------------------
-- Consultas derivadas do razão (os módulos leem daqui, nunca calculam por conta própria)
-- ---------------------------------------------------------------------
CREATE VIEW v_account_balance WITH (security_invoker = true) AS
SELECT fa.household_id, fa.id AS account_id, fa.name,
       COALESCE(sum(l.amount), 0)::numeric(18,2) AS balance
  FROM financial_account fa
  LEFT JOIN journal_line l ON l.ledger_account_id = fa.ledger_account_id
 GROUP BY fa.household_id, fa.id, fa.name;

CREATE FUNCTION account_balance_at(p_account uuid, p_day date) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(l.amount), 0)::numeric(18,2)
    FROM financial_account fa
    JOIN journal_line l ON l.ledger_account_id = fa.ledger_account_id
    JOIN journal_entry e ON e.id = l.entry_id
   WHERE fa.id = p_account AND e.settlement_date <= p_day
$$;

CREATE VIEW v_monthly_result WITH (security_invoker = true) AS
SELECT e.household_id, e.competence,
       (-sum(l.amount) FILTER (WHERE la.kind = 'income'))::numeric(18,2)  AS income,
       ( sum(l.amount) FILTER (WHERE la.kind = 'expense'))::numeric(18,2) AS expense
  FROM journal_entry e
  JOIN journal_line l   ON l.entry_id = e.id
  JOIN ledger_account la ON la.id = l.ledger_account_id
 WHERE la.kind IN ('income', 'expense')
 GROUP BY e.household_id, e.competence;

-- ---------------------------------------------------------------------
-- Row Level Security: segunda barreira além do backend.
-- O backend executa SET LOCAL app.household_id = '<uuid>' em cada transação.
-- ---------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_account','institution','financial_account','category',
                           'financial_event','journal_entry','journal_line','audit_log','statement_link','credit_card','installment_plan','card_invoice_credit','card_payment','financial_goal','goal_movement'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY household_isolation ON %I
                      USING (household_id = current_setting('app.household_id', true)::uuid)
                      WITH CHECK (household_id = current_setting('app.household_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

COMMIT;
