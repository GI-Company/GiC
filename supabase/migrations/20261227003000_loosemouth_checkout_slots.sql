-- One slot across plans and server instances. Never store a hosted payment URL.
create table public.loosemouth_checkout_slots (
  user_id uuid primary key references auth.users(id) on delete cascade,
  attempt uuid not null default gen_random_uuid(),
  tier text not null check (tier in ('paid','enhanced')),
  created_at timestamptz not null default now(),
  session_id text unique
);
alter table public.loosemouth_checkout_slots enable row level security;
revoke all on public.loosemouth_checkout_slots from public, anon, authenticated;
grant select, insert, update on public.loosemouth_checkout_slots to service_role;

-- Only the server can attest that Stripe reported a session expired or
-- completed. A completed session stays pinned until its subscription ends.
create function public.reserve_loosemouth_checkout(
  p_user uuid, p_tier text, p_previous text default null, p_subscription text default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  slot public.loosemouth_checkout_slots;
  ent public.loosemouth_billing_entitlements;
begin
  insert into public.loosemouth_checkout_slots(user_id, tier)
    values (p_user, p_tier) on conflict (user_id) do nothing;
  select * into strict slot from public.loosemouth_checkout_slots where user_id = p_user for update;
  select * into ent from public.loosemouth_billing_entitlements where user_id = p_user;
  if ent.subscription_status in ('active','trialing') then
    return jsonb_build_object('state','subscribed');
  end if;

  -- An unbound attempt cannot have released a URL. A stale bind must
  -- match the attempt UUID, even if Stripe finishes after replacement.
  if (slot.session_id is null and slot.created_at < now() - interval '15 minutes')
     or (slot.session_id = p_previous and (p_subscription is null or
         (ent.stripe_subscription_id = p_subscription and ent.subscription_status in ('canceled','incomplete_expired')))) then
    update public.loosemouth_checkout_slots
      set attempt = gen_random_uuid(), tier = p_tier, created_at = now(), session_id = null
      where user_id = p_user returning * into slot;
  end if;
  return jsonb_build_object('state','reserved','tier',slot.tier,'attempt',slot.attempt,
                            'session',slot.session_id,'history',case when ent.user_id is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
                              'stripe_customer_id',ent.stripe_customer_id,
                              'trial_started_at',ent.trial_started_at,
                              'subscription_status',ent.subscription_status)) end);
end;
$$;
revoke all on function public.reserve_loosemouth_checkout(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.reserve_loosemouth_checkout(uuid,text,text,text) to service_role;
