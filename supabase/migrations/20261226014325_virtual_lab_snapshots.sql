-- Immutable, account-scoped revisions. A project groups snapshots by exact name.
create table public.virtual_lab_snapshots (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  slot smallint not null check (slot between 1 and 40),
  project text not null check (char_length(btrim(project)) between 1 and 80 and project = btrim(project)),
  title text not null check (char_length(btrim(title)) between 1 and 100 and title = btrim(title)),
  body text not null check (octet_length(body) between 1 and 2000000),
  sha256 text not null check (sha256 = encode(pg_catalog.sha256(convert_to(body, 'UTF8')), 'hex')),
  unique(owner_id, slot),
  unique(owner_id, project, sha256)
);
alter table public.virtual_lab_snapshots enable row level security;
revoke all on public.virtual_lab_snapshots from public, anon, authenticated, service_role;
grant select, delete on public.virtual_lab_snapshots to authenticated;
grant insert (slot, project, title, body, sha256) on public.virtual_lab_snapshots to authenticated;

-- A restrictive policy also applies if another permissive policy is added.
create policy "Owner only" on public.virtual_lab_snapshots
  as restrictive for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
-- FOR ALL inherits USING for insert checks. No UPDATE grant.
create policy "Active cockpit subscription" on public.virtual_lab_snapshots
  for all to authenticated using (
    (select public.has_loosemouth_tier('paid')) or exists (
      select 1 from public.virtual_lab_billing_entitlements e
      where e.user_id = (select auth.uid()) and e.tier in ('researcher','laboratory')
        and e.subscription_status in ('active','trialing')
    )
  );
