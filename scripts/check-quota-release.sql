-- Run against the verified GIC database before a quota application release.
-- Every field must be true. This reads catalogs and migration history only.
-- The original quota counter was recorded on hosted GIC as 20261002214558.
-- Verify its actual schema below. Migration 20261217093000 is the receipt migration.
begin read only;

with objects as (
  select to_regclass('public.inference_rate_limits') as counter,
         to_regclass('public.inference_quota_receipts') as receipts,
         to_regclass('public.inference_quota_receipts_expiry_idx') as expiry,
         to_regprocedure('public.consume_inference_quota(text,integer,integer)') as legacy_rpc,
         to_regprocedure('public.consume_inference_quota_once(text,integer,integer,text,uuid)') as receipt_rpc
),
roles as (
  select oid, rolname from pg_catalog.pg_roles
  where rolname in ('anon', 'authenticated', 'service_role')
)
select exists (
         select 1 from supabase_migrations.schema_migrations
         where version = '20261217093000'
       ) as migration_recorded,
       exists (
         select 1 from pg_catalog.pg_constraint
         where conrelid = counter and contype = 'p'
           and pg_get_constraintdef(oid) = 'PRIMARY KEY (actor_key)'
       ) as legacy_counter_key,
       coalesce(
         pg_get_function_result(legacy_rpc) =
           'TABLE(allowed boolean, remaining integer, reset_at timestamp with time zone)',
         false
       ) as legacy_rpc_shape,
       exists (
         select 1 from pg_catalog.pg_class where oid = receipts and relrowsecurity
       ) as receipt_rls_enabled,
       exists (
         select 1 from pg_catalog.pg_index
         where indexrelid = expiry and indrelid = receipts and indisvalid
           and indnkeyatts = 1 and indpred is null
           and pg_get_indexdef(indexrelid, 1, false) = 'expires_at'
       ) as receipt_expiry_index,
       exists (
         select 1 from pg_catalog.pg_proc where oid = receipt_rpc and prosecdef
           and pg_get_function_result(oid) =
             'TABLE(allowed boolean, remaining integer, reset_at timestamp with time zone, duplicate boolean)'
           and proargnames[1:5] =
             array['p_actor_key', 'p_limit', 'p_window_seconds', 'p_operation', 'p_request_id']
       ) as receipt_rpc_contract,
       receipts is not null and (
         select count(*) = 3 and bool_and(
           not has_table_privilege(oid, receipts, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           and not has_any_column_privilege(oid, receipts, 'SELECT, INSERT, UPDATE, REFERENCES')
         ) from roles
       ) as receipt_data_access_closed,
       receipt_rpc is not null and (
         select count(*) = 3 and bool_and(
           has_function_privilege(oid, receipt_rpc, 'EXECUTE') = (rolname = 'service_role')
         ) from roles
       ) as receipt_rpc_service_role_only
from objects;

rollback;
