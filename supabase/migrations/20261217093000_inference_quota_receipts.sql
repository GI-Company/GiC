-- Additive companion to consume_inference_quota. Existing clients keep the same counter.
-- No prompt, token, response or raw identifier is stored here.
create table public.inference_quota_receipts (
  actor_key text not null references public.inference_rate_limits(actor_key) on delete cascade,
  operation text not null,
  request_id uuid not null,
  expires_at timestamptz not null,
  primary key (actor_key, operation, request_id)
);

create index inference_quota_receipts_expiry_idx on public.inference_quota_receipts (expires_at);

alter table public.inference_quota_receipts enable row level security;
revoke all on public.inference_quota_receipts from public, anon, authenticated, service_role;

create function public.consume_inference_quota_once(
  p_actor_key text, p_limit integer, p_window_seconds integer,
  p_operation text, p_request_id uuid
)
returns table (allowed boolean, remaining integer, reset_at timestamptz, duplicate boolean)
language plpgsql security definer set search_path = ''
as $$
declare
  decision record;
  seen_until timestamptz;
begin
  if p_actor_key is null or length(p_actor_key) not between 8 and 256
     or p_limit is null or p_limit < 1 or p_window_seconds is null or p_window_seconds < 1
     or p_operation is null or p_operation !~ '^[a-z][a-z0-9_-]{0,47}$'
     or p_request_id is null then
    raise exception 'invalid quota claim' using errcode = '22023';
  end if;

  -- Take the same row lock as the legacy counter before inspecting receipts.
  insert into public.inference_rate_limits(actor_key) values (p_actor_key)
    on conflict (actor_key) do nothing;
  perform 1 from public.inference_rate_limits where actor_key = p_actor_key for update;

  delete from public.inference_quota_receipts
    where actor_key = p_actor_key and operation = p_operation and request_id = p_request_id
      and expires_at <= clock_timestamp();
  select expires_at into seen_until from public.inference_quota_receipts
    where actor_key = p_actor_key and operation = p_operation and request_id = p_request_id;
  if found then
    -- Never replay an authorization to run the provider. Map this to HTTP 409.
    return query select false, null::integer, seen_until, true;
    return;
  end if;

  select * into strict decision
    from public.consume_inference_quota(p_actor_key, p_limit, p_window_seconds);
  -- Denials cannot authorize work and must not grow the receipt table.
  if decision.allowed then
    insert into public.inference_quota_receipts(actor_key, operation, request_id, expires_at)
      values (p_actor_key, p_operation, p_request_id, decision.reset_at);

    -- Amortize expiry across successful claims, including actors who never
    -- return. Skip rows being processed elsewhere instead of blocking a claim.
    with expired as (
      select r.actor_key, r.operation, r.request_id
      from public.inference_quota_receipts r
      where r.expires_at <= statement_timestamp()
      order by r.expires_at
      limit 8 for update skip locked
    )
    delete from public.inference_quota_receipts r using expired e
      where (r.actor_key, r.operation, r.request_id) = (e.actor_key, e.operation, e.request_id);
  end if;
  return query select decision.allowed, decision.remaining, decision.reset_at, false;
end;
$$;

revoke all on function public.consume_inference_quota_once(text,integer,integer,text,uuid)
  from public, anon, authenticated;
grant execute on function public.consume_inference_quota_once(text,integer,integer,text,uuid)
  to service_role;
