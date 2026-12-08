-- =====================================================================
-- 002: contas de usuário (login próprio), CDI oficial com histórico,
-- investimentos CDB e plano mensal das metas.
-- =====================================================================
BEGIN;

-- ---------------------------------------------------------------------
-- Usuários e sessões
-- Senha: só o hash (scrypt, com sal e parâmetros no próprio texto). Nunca a senha.
-- Tokens de sessão e de recuperação: só o SHA-256 do token; o token em si fica no cliente.
-- ---------------------------------------------------------------------
ALTER TABLE app_user
  ADD COLUMN name          text NOT NULL DEFAULT '' CHECK (length(name) <= 80),
  ADD COLUMN password_hash text CHECK (password_hash IS NULL OR password_hash LIKE 'scrypt$%'),
  ADD COLUMN tutorial_done_at timestamptz,
  ADD COLUMN tips_seen     text[] NOT NULL DEFAULT '{}',
  ADD COLUMN updated_at    timestamptz NOT NULL DEFAULT now();
-- E-mail único sem diferenciar maiúsculas.
ALTER TABLE app_user DROP CONSTRAINT app_user_email_key;
CREATE UNIQUE INDEX app_user_email_lower ON app_user (lower(email));
ALTER TABLE app_user ADD CONSTRAINT app_user_email_format CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$');

CREATE TABLE auth_session (
  token_hash   bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  user_agent   text,
  CHECK (expires_at > created_at)
);
CREATE INDEX auth_session_user ON auth_session (user_id);

CREATE TABLE password_reset (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  CHECK (expires_at > created_at)
);

-- Tentativas de login, para bloquear força bruta por e-mail.
CREATE TABLE login_attempt (
  email      text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  ok         boolean NOT NULL
);
CREATE INDEX login_attempt_email_at ON login_attempt (lower(email), at DESC);

-- ---------------------------------------------------------------------
-- CDI oficial (Banco Central, SGS 4389, % a.a. base 252). Dado público, um por data.
-- Nunca se grava taxa estimada aqui: projeções são calculadas, não armazenadas.
-- ---------------------------------------------------------------------
CREATE TABLE cdi_rate (
  reference_date date PRIMARY KEY,
  annual_rate    numeric(9,6) NOT NULL CHECK (annual_rate > 0 AND annual_rate < 100),
  source         text NOT NULL,
  fetched_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cdi_sync_log (
  id          bigserial PRIMARY KEY,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  source      text NOT NULL,
  ok          boolean NOT NULL,
  added       integer NOT NULL DEFAULT 0,
  last_date   date,
  error       text,
  CHECK (ok OR error IS NOT NULL)
);

-- ---------------------------------------------------------------------
-- Investimentos
-- ---------------------------------------------------------------------
ALTER TABLE financial_account DROP CONSTRAINT financial_account_type_check;
ALTER TABLE financial_account ADD CONSTRAINT financial_account_type_check
  CHECK (type IN ('checking', 'savings', 'cash', 'digital_wallet', 'investment', 'other'));

ALTER TABLE financial_event DROP CONSTRAINT financial_event_type_check;
ALTER TABLE financial_event ADD CONSTRAINT financial_event_type_check
  CHECK (type IN ('opening_balance', 'income', 'expense', 'transfer', 'reversal', 'correction', 'card_purchase', 'card_payment', 'void',
                  'investment_opening', 'investment_redemption'));

ALTER TABLE financial_goal
  ADD COLUMN monthly_plan numeric(18,2) CHECK (monthly_plan IS NULL OR monthly_plan > 0);

CREATE TABLE investment (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  kind          text NOT NULL DEFAULT 'cdb' CHECK (kind = 'cdb'),
  name          text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  institution   text,
  cdi_percent   numeric(5,2) NOT NULL CHECK (cdi_percent >= 1 AND cdi_percent <= 300),
  liquidity     text NOT NULL CHECK (liquidity IN ('daily', 'maturity')),
  maturity      date,
  account_id    uuid NOT NULL,
  goal_id       uuid,
  created_on    date NOT NULL,
  archived      boolean NOT NULL DEFAULT false,
  version       integer NOT NULL DEFAULT 1,
  UNIQUE (household_id, id),
  UNIQUE (account_id),
  CHECK (liquidity = 'daily' OR maturity IS NOT NULL),
  CHECK (maturity IS NULL OR maturity > created_on),
  FOREIGN KEY (household_id, account_id) REFERENCES financial_account (household_id, id),
  FOREIGN KEY (household_id, goal_id) REFERENCES financial_goal (household_id, id)
);

-- A conta de um investimento tem de ser do tipo investimento.
CREATE FUNCTION investment_account_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT type FROM financial_account WHERE id = NEW.account_id) <> 'investment' THEN
    RAISE EXCEPTION 'NOT_INVESTMENT: a conta do investimento precisa ser do tipo investimento';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER investment_account_type BEFORE INSERT OR UPDATE OF account_id ON investment
  FOR EACH ROW EXECUTE FUNCTION investment_account_type();

CREATE TABLE investment_lot (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  investment_id uuid NOT NULL,
  applied_on    date NOT NULL,
  principal     numeric(18,2) NOT NULL CHECK (principal > 0),
  entry_id      uuid NOT NULL REFERENCES journal_entry(id),
  from_account_id uuid,
  earmark_moved numeric(18,2) CHECK (earmark_moved IS NULL OR earmark_moved > 0),
  FOREIGN KEY (household_id, investment_id) REFERENCES investment (household_id, id)
);

CREATE TABLE investment_redemption (
  id            uuid PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES household(id),
  investment_id uuid NOT NULL,
  redeemed_on   date NOT NULL,
  gross         numeric(18,2) NOT NULL CHECK (gross > 0),
  principal     numeric(18,2) NOT NULL CHECK (principal > 0),
  iof           numeric(18,2) NOT NULL CHECK (iof >= 0),
  ir            numeric(18,2) NOT NULL CHECK (ir >= 0),
  net           numeric(18,2) NOT NULL,
  entry_id      uuid NOT NULL REFERENCES journal_entry(id),
  to_account_id uuid NOT NULL,
  kept_in_goal  numeric(18,2),
  CHECK (net = gross - iof - ir),
  CHECK (gross >= principal),
  FOREIGN KEY (household_id, investment_id) REFERENCES investment (household_id, id)
);

CREATE TABLE investment_redemption_part (
  redemption_id uuid NOT NULL REFERENCES investment_redemption(id) ON DELETE CASCADE,
  lot_id        uuid NOT NULL REFERENCES investment_lot(id),
  household_id  uuid NOT NULL REFERENCES household(id),
  principal     numeric(18,2) NOT NULL CHECK (principal > 0),
  gross         numeric(18,2) NOT NULL,
  iof           numeric(18,2) NOT NULL CHECK (iof >= 0),
  ir            numeric(18,2) NOT NULL CHECK (ir >= 0),
  PRIMARY KEY (redemption_id, lot_id)
);

-- Resgates não consomem mais principal do que o aporte tem.
CREATE FUNCTION lot_not_overdrawn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT COALESCE(SUM(principal), 0) FROM investment_redemption_part WHERE lot_id = NEW.lot_id)
     > (SELECT principal FROM investment_lot WHERE id = NEW.lot_id) THEN
    RAISE EXCEPTION 'LOT_OVERDRAWN: resgate maior que o aporte';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER lot_not_overdrawn AFTER INSERT OR UPDATE ON investment_redemption_part
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lot_not_overdrawn();

-- ---------------------------------------------------------------------
-- Isolamento por usuário (household) também nas novas tabelas.
-- ---------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['investment','investment_lot','investment_redemption','investment_redemption_part'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY household_isolation ON %I
                      USING (household_id = current_setting('app.household_id', true)::uuid)
                      WITH CHECK (household_id = current_setting('app.household_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

-- Sessões e recuperação: só o próprio usuário enxerga as suas.
ALTER TABLE auth_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_session FORCE ROW LEVEL SECURITY;
CREATE POLICY own_sessions ON auth_session
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);

COMMIT;
