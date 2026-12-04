-- 130_whatsapp_config_es_columns — Embedded Signup S2 (migration 071, PROPOSAL).
-- The ES columns exist, two_step_pin is a secret, the CHECKs hold, and `authenticated`
-- (an account admin's browser session included) cannot write any ES column: INSERT/UPDATE
-- on whatsapp_config is column-level, limited to the columns the app writes today.
-- Runs against the REAL least-privilege grants (never calls
-- tests.emulate_legacy_data_api_grants(), like 070/080), so it is valid in all three CI
-- passes. Every "cannot" has a positive control.
-- NOT RUN in the authoring session (no local Supabase) — run in CI / local before merge.
begin;
select * from no_plan();

select tests.guard();
select tests.seed_world();

create temp table es_cols (col text);
insert into es_cols values
  ('connection_method'), ('coexistence'), ('connection_status'), ('token_kind'),
  ('token_expires_at'), ('connected_by'), ('two_step_pin');

-- Columns the app writes with an RLS-scoped client today (audit of src/, 2026-12).
create temp table ins_cols (col text);
insert into ins_cols values
  ('account_id'), ('user_id'), ('phone_number_id'), ('waba_id'), ('access_token'), ('verify_token'),
  ('status'), ('connected_at'), ('registered_at'), ('subscribed_apps_at'),
  ('last_registration_error'), ('updated_at');
create temp table upd_cols (col text);
insert into upd_cols values
  ('phone_number_id'), ('waba_id'), ('access_token'), ('verify_token'),
  ('status'), ('connected_at'), ('registered_at'), ('subscribed_apps_at'),
  ('last_registration_error'), ('updated_at'), ('mirror_inbound_media');

-- ---- the columns exist, with the right defaults ---------------------------------------------
select is((select string_agg(e.col, ', ' order by e.col) from es_cols e
            where not exists (select 1 from information_schema.columns c
                               where c.table_schema = 'public' and c.table_name = 'whatsapp_config' and c.column_name = e.col)),
          null, 'every ES column exists on whatsapp_config');
select is((select coexistence from public.whatsapp_config where phone_number_id = 'phone-id-a'),
          false, 'coexistence defaults to false for an existing row');
select is((select count(*)::int from public.whatsapp_config
            where phone_number_id = 'phone-id-a'
              and connection_method is null and connection_status is null and token_kind is null
              and token_expires_at is null and connected_by is null and two_step_pin is null),
          1, 'the other ES columns are NULL (nullable, additive) for an existing row');

-- ---- two_step_pin is a SECRET ---------------------------------------------------------------
select ok(not has_column_privilege('authenticated', 'public.whatsapp_config', 'two_step_pin', 'SELECT'),
  'authenticated has no SELECT on two_step_pin');
select ok(not has_column_privilege('anon', 'public.whatsapp_config', 'two_step_pin', 'SELECT'),
  'anon has no SELECT on two_step_pin');
select ok(has_column_privilege('service_role', 'public.whatsapp_config', 'two_step_pin', 'SELECT')
      and has_column_privilege('service_role', 'public.whatsapp_config', 'two_step_pin', 'INSERT')
      and has_column_privilege('service_role', 'public.whatsapp_config', 'two_step_pin', 'UPDATE'),
  'POSITIVE CONTROL: service_role can read and write two_step_pin');
select is(tests.probe_count_strict(tests.u('a_owner'),
  format('select two_step_pin from public.whatsapp_config where account_id = %L', tests.u('a_acct'))),
  'err=42501', 'even an owner of the account cannot select two_step_pin');

-- ---- the non-secret ES columns are readable (positive control) ---------------------------------
select is((select string_agg(e.col, ', ' order by e.col) from es_cols e
            where e.col <> 'two_step_pin'
              and not has_column_privilege('authenticated', 'public.whatsapp_config', e.col, 'SELECT')),
          null, 'POSITIVE CONTROL: authenticated can SELECT every non-secret ES column');
select ok(tests.probe_count(tests.u('a_admin'),
  format('select connection_status, coexistence, connection_method from public.whatsapp_config where account_id = %L', tests.u('a_acct'))) ~ '^n=[1-9]',
  'POSITIVE CONTROL: an admin reads the non-secret ES columns of their own account');

-- ---- CHECK constraints --------------------------------------------------------------------------
select throws_ok(
  $$update public.whatsapp_config set connection_method = 'bogus' where phone_number_id = 'phone-id-a'$$,
  '23514', null, 'connection_method outside {manual, embedded_signup, coexistence} is rejected');
select throws_ok(
  $$update public.whatsapp_config set connection_status = 'bogus' where phone_number_id = 'phone-id-a'$$,
  '23514', null, 'connection_status outside the state set is rejected');
select throws_ok(
  $$update public.whatsapp_config set token_kind = 'bogus' where phone_number_id = 'phone-id-a'$$,
  '23514', null, 'token_kind outside {manual, business_integration, system_user} is rejected');
select lives_ok(
  $$update public.whatsapp_config
       set connection_method = 'embedded_signup', connection_status = 'pending_setup',
           token_kind = 'business_integration', coexistence = false
     where phone_number_id = 'phone-id-a'$$,
  'POSITIVE CONTROL: valid ES values are accepted');
select lives_ok(
  $$update public.whatsapp_config
       set connection_method = 'coexistence', connection_status = 'needs_attention', coexistence = true
     where phone_number_id = 'phone-id-a'$$,
  'POSITIVE CONTROL: coexistence values are accepted');

-- ---- write-privilege matrix: column-level INSERT/UPDATE for authenticated ----------------------
select ok(not has_table_privilege('authenticated', 'public.whatsapp_config', 'INSERT')
      and not has_table_privilege('authenticated', 'public.whatsapp_config', 'UPDATE'),
  'authenticated holds no TABLE-level INSERT or UPDATE on whatsapp_config');
select ok(has_table_privilege('authenticated', 'public.whatsapp_config', 'DELETE'),
  'DELETE is unchanged (authenticated keeps it; RLS limits it to admins)');

select is((select string_agg(i.col, ', ' order by i.col) from ins_cols i
            where not has_column_privilege('authenticated', 'public.whatsapp_config', i.col, 'INSERT')),
          null, 'POSITIVE CONTROL: authenticated can still INSERT every audited column');
select is((select string_agg(u.col, ', ' order by u.col) from upd_cols u
            where not has_column_privilege('authenticated', 'public.whatsapp_config', u.col, 'UPDATE')),
          null, 'POSITIVE CONTROL: authenticated can still UPDATE every audited column');

select is((select string_agg(c.column_name::text, ', ' order by c.column_name)
             from information_schema.columns c
            where c.table_schema = 'public' and c.table_name = 'whatsapp_config'
              and c.column_name not in (select col from ins_cols)
              and has_column_privilege('authenticated', 'public.whatsapp_config', c.column_name::text, 'INSERT')),
          null, 'authenticated cannot INSERT any column outside the audited list');
select is((select string_agg(c.column_name::text, ', ' order by c.column_name)
             from information_schema.columns c
            where c.table_schema = 'public' and c.table_name = 'whatsapp_config'
              and c.column_name not in (select col from upd_cols)
              and has_column_privilege('authenticated', 'public.whatsapp_config', c.column_name::text, 'UPDATE')),
          null, 'authenticated cannot UPDATE any column outside the audited list');

select is((select string_agg(e.col || ':' || p.priv, ', ' order by e.col, p.priv)
             from es_cols e cross join (values ('INSERT'), ('UPDATE')) p(priv)
            where has_column_privilege('authenticated', 'public.whatsapp_config', e.col, p.priv)),
          null, 'authenticated cannot write ANY ES column (service_role only)');
select is((select string_agg(e.col || ':' || p.priv, ', ' order by e.col, p.priv)
             from es_cols e cross join (values ('INSERT'), ('UPDATE')) p(priv)
            where has_column_privilege('anon', 'public.whatsapp_config', e.col, p.priv)),
          null, 'anon cannot write any ES column');
select is((select string_agg(e.col || ':' || p.priv, ', ' order by e.col, p.priv)
             from es_cols e cross join (values ('INSERT'), ('UPDATE')) p(priv)
            where not has_column_privilege('service_role', 'public.whatsapp_config', e.col, p.priv)),
          null, 'POSITIVE CONTROL: service_role can write every ES column');

-- ---- behaviour: an RLS-scoped account admin --------------------------------------------------------
select is(tests.probe_dml_strict(tests.u('a_admin'),
  format('update public.whatsapp_config set connection_status = %L where account_id = %L', 'connected', tests.u('a_acct'))),
  'err=42501', 'an admin cannot update connection_status through the Data API');
select is(tests.probe_dml_strict(tests.u('a_admin'),
  format('update public.whatsapp_config set two_step_pin = %L where account_id = %L', 'x', tests.u('a_acct'))),
  'err=42501', 'an admin cannot write two_step_pin through the Data API');
select is(tests.probe_dml_strict(tests.u('a_admin'),
  format('update public.whatsapp_config set connected_by = %L where account_id = %L', tests.u('a_admin'), tests.u('a_acct'))),
  'err=42501', 'an admin cannot forge connected_by');
select is(tests.probe_dml_strict(tests.u('a_admin'),
  format('update public.whatsapp_config set account_id = %L where account_id = %L', tests.u('b_acct'), tests.u('a_acct'))),
  'err=42501', 'an admin can no longer move a row to another account (account_id is not UPDATE-able)');
select ok(tests.probe_dml_strict(tests.u('a_admin'),
  format('update public.whatsapp_config set mirror_inbound_media = mirror_inbound_media, last_registration_error = null where account_id = %L', tests.u('a_acct'))) ~ '^n=[1-9]',
  'POSITIVE CONTROL: an admin can still update the audited columns (settings save)');
select is(tests.probe_dml_strict(tests.u('a_viewer'),
  format('update public.whatsapp_config set mirror_inbound_media = mirror_inbound_media where account_id = %L', tests.u('a_acct'))),
  'n=0', 'RLS still refuses a viewer on an audited column');

select * from finish();
rollback;
