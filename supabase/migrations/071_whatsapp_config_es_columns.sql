-- ============================================================
-- 071_whatsapp_config_es_columns.sql — Embedded Signup S2 (PROPOSAL, FILE ONLY)
--
-- STATUS: NOT APPLIED ANYWHERE. Do not run `supabase db push` / `db reset`
-- against any hosted project from this file. Staging-first, explicit owner
-- approval required (docs/architecture/09-es-coexistence-build-plan.md §3 S2).
-- CI replays it on a throw-away local database only.
--
-- Adds the Embedded Signup columns to whatsapp_config and closes the direct
-- Data API write path to them.
--
-- New columns (all written ONLY by the server with the service role):
--   connection_method  'manual' | 'embedded_signup' | 'coexistence'   (NULL = legacy row)
--   coexistence        true for a number that stays on the WhatsApp Business app
--   connection_status  'pending_setup' | 'connected' | 'needs_attention' | 'disconnected'
--                      (richer than the legacy `status` CHECK, which stays unchanged)
--   token_kind         'manual' | 'business_integration' | 'system_user'   (values (verify))
--   token_expires_at   when Meta says the token lapses, if it does
--   connected_by       the member who connected the number (audit)
--   two_step_pin       SECRET. The server-generated 2-step-verification PIN used to
--                      /register a Cloud API number (path A). Owner decision: it is stored
--                      ENCRYPTED with the existing token-encryption helper (AES-256-GCM,
--                      the same ENCRYPTION_KEY as access_token), NEVER returned to any
--                      client and NEVER logged. It is NOT readable by `authenticated` or
--                      `anon`: only the service role reads it, through
--                      src/lib/credentials/server.ts (CREDENTIAL_COLUMNS, added with the
--                      application code). Never put it in public-columns.ts.
--
-- Why the grant rework (Option A, owner decision): `authenticated` holds a TABLE-level
-- INSERT/UPDATE grant on whatsapp_config (061), and the RLS policies (017) let any account
-- admin write. Without this, an admin could forge connection_status / connected_by /
-- token_kind or plant text in two_step_pin straight through the Data API. A column
-- privilege cannot subtract from a table-level grant, so this migration revokes the
-- table-level INSERT/UPDATE and grants them back on an explicit column list: exactly the
-- columns the app writes with an RLS-scoped client today (config POST in
-- src/app/api/whatsapp/config/route.ts, and the media-retention switch in
-- src/components/settings/whatsapp-config.tsx). Every other column, including all
-- ES columns, is service_role-write-only. DELETE and the RLS policies are unchanged.
--
-- Side effect (intended): account_id and user_id are no longer UPDATE-able by
-- `authenticated`. No app code updates them, and the UPDATE policy has no WITH CHECK, so
-- they could previously be used to move a row to another account.
--
-- NEW COLUMNS LATER: a column added to whatsapp_config afterwards is neither readable nor
-- writable by `authenticated` until it is listed here or in a later migration (fail-closed).
--
-- The CI "legacy grants" pass re-applies 061 (table-wide grants) and 063 over this, so this
-- file is re-applied after them (.github/workflows/migrations.yml). It is idempotent.
--
-- ROLLBACK (the table-level grants return; ES columns become admin-writable again):
--   ALTER TABLE public.whatsapp_config
--     DROP COLUMN IF EXISTS two_step_pin, DROP COLUMN IF EXISTS connected_by,
--     DROP COLUMN IF EXISTS token_expires_at, DROP COLUMN IF EXISTS token_kind,
--     DROP COLUMN IF EXISTS connection_status, DROP COLUMN IF EXISTS coexistence,
--     DROP COLUMN IF EXISTS connection_method;
--   GRANT INSERT, UPDATE ON public.whatsapp_config TO authenticated;
-- ============================================================

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS connection_method text,
  ADD COLUMN IF NOT EXISTS coexistence       boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS connection_status text,
  ADD COLUMN IF NOT EXISTS token_kind        text,
  ADD COLUMN IF NOT EXISTS token_expires_at  timestamptz,
  ADD COLUMN IF NOT EXISTS connected_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS two_step_pin      text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_connection_method_check'
      AND conrelid = 'public.whatsapp_config'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_connection_method_check
      CHECK (connection_method IS NULL
             OR connection_method IN ('manual', 'embedded_signup', 'coexistence'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_connection_status_check'
      AND conrelid = 'public.whatsapp_config'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_connection_status_check
      CHECK (connection_status IS NULL
             OR connection_status IN ('pending_setup', 'connected', 'needs_attention', 'disconnected'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_token_kind_check'
      AND conrelid = 'public.whatsapp_config'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_token_kind_check
      CHECK (token_kind IS NULL
             OR token_kind IN ('manual', 'business_integration', 'system_user'));
  END IF;
END $$;

COMMENT ON COLUMN public.whatsapp_config.two_step_pin IS
  'SECRET. Encrypted (AES-256-GCM, ENCRYPTION_KEY, same helper as access_token) 2-step PIN. '
  'service_role read/write only; never returned to a client, never logged.';

-- Writes: replace the table-level INSERT/UPDATE with explicit column lists (see header).
REVOKE INSERT, UPDATE ON public.whatsapp_config FROM authenticated;

GRANT INSERT (
  account_id, user_id, phone_number_id, waba_id, access_token, verify_token,
  status, connected_at, registered_at, subscribed_apps_at,
  last_registration_error, updated_at
) ON public.whatsapp_config TO authenticated;

GRANT UPDATE (
  phone_number_id, waba_id, access_token, verify_token,
  status, connected_at, registered_at, subscribed_apps_at,
  last_registration_error, updated_at, mirror_inbound_media
) ON public.whatsapp_config TO authenticated;

-- Reads: the new NON-secret columns only. two_step_pin gets no grant (fail-closed, 063).
GRANT SELECT (
  connection_method, coexistence, connection_status, token_kind,
  token_expires_at, connected_by
) ON public.whatsapp_config TO authenticated;
