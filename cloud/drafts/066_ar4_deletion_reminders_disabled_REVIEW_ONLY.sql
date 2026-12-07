-- AR-4 compatibility transition, REVIEW ONLY. Quiesce/drain old SMTP worker
-- and API writes first; do not apply to a managed DB without separate approval.
-- Keep inert legacy columns/table for version-1 security checkpoint restore and
-- stable RPC signatures/ACL for old clients. No deletion proof, tombstone,
-- session revoke, cooldown, synchronization receipt or account cleanup changes.
begin;
set local lock_timeout='5s';
lock table shoppingapp_deletion.challenges, shoppingapp_deletion.tombstones,
  shoppingapp_deletion.devices, shoppingapp_deletion.mail, shoppingapp_deletion.reminders
  in share row exclusive mode nowait;

create or replace function public.request_account_deletion(p_remind boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  sid uuid;
  account_email text;
  challenge_id uuid := gen_random_uuid();
  random_bytes bytea := extensions.gen_random_bytes(3);
  code text := lpad(((get_byte(random_bytes,0) * 65536 + get_byte(random_bytes,1) * 256 + get_byte(random_bytes,2)) % 1000000)::text, 6, '0');
  expiry timestamptz := now() + interval '10 minutes';
  previous shoppingapp_deletion.challenges;
begin
  perform pg_advisory_xact_lock(shoppingapp_deletion.lock_key(actor));
  sid := shoppingapp_deletion.session_id(actor);
  select * into previous from shoppingapp_deletion.challenges where account_id=actor;
  if previous.requested_at > now() - interval '1 minute' then
    return jsonb_build_object('status','wait');
  end if;
  select email into account_email from auth.users where id=actor and email_confirmed_at is not null;
  if account_email is null then raise exception 'Confirmed email required' using errcode='42501'; end if;
  delete from shoppingapp_deletion.mail where account_id=actor and kind='code';
  delete from shoppingapp_deletion.challenges where account_id=actor;
  insert into shoppingapp_deletion.challenges(account_id,id,session_id,code_key,email_key,expires_at,remind)
    values(actor,challenge_id,sid,shoppingapp_deletion.digest(challenge_id::text || ':' || code),
      shoppingapp_deletion.digest('email:' || lower(btrim(account_email))),expiry,false);
  insert into shoppingapp_deletion.mail(id,account_id,kind,email,code,expires_at)
    values(challenge_id,actor,'code',account_email,code,expiry);
  return jsonb_build_object('status','requested','id',challenge_id,'expiresAt',expiry);
end;
$$;

create or replace function public.confirm_account_deletion(p_challenge uuid, p_code text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  sid uuid;
  challenge shoppingapp_deletion.challenges;
  account_email text;
  email_digest bytea;
begin
  if actor is null then raise exception 'Active account session required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(shoppingapp_deletion.lock_key(actor));
  if not shoppingapp_deletion.account_is_active() then return 'deleted'; end if;
  sid := shoppingapp_deletion.session_id(actor);
  select * into challenge from shoppingapp_deletion.challenges where account_id=actor;
  if challenge.id is distinct from p_challenge or challenge.session_id is distinct from sid then return 'expired'; end if;
  if challenge.expires_at <= now() or challenge.attempts >= 5 then return 'expired'; end if;
  if p_code is null or p_code !~ '^[0-9]{6}$'
    or challenge.code_key <> shoppingapp_deletion.digest(challenge.id::text || ':' || p_code) then
    update shoppingapp_deletion.challenges set attempts=attempts+1 where account_id=actor;
    return case when challenge.attempts=4 then 'expired' else 'invalid' end;
  end if;

  select email into account_email from auth.users where id=actor for update;
  email_digest := shoppingapp_deletion.digest('email:' || lower(btrim(account_email)));
  if email_digest is distinct from challenge.email_key then return 'expired'; end if;
  perform pg_advisory_xact_lock(hashtextextended(encode(email_digest, 'hex'), 0));
  insert into shoppingapp_deletion.tombstones(account_id,email_key) values(actor,email_digest);
  delete from shoppingapp_deletion.challenges where account_id=actor;
  delete from shoppingapp_deletion.mail where account_id=actor and kind='code';
  perform shoppingapp_deletion.revoke_account(actor);
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    perform realtime.send('{}'::jsonb, 'account_deleted', 'account-deletion:' || actor::text, true);
  end if;
  return 'deleted';
end;
$$;

create or replace function public.acknowledge_account_deletion(p_account uuid,p_device uuid,p_proof uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  -- Former unprotected entry point remains revoked by 044.
  return;
end;
$$;

create or replace function public.acknowledge_account_deletion_installation(p_account uuid,p_device uuid,p_proof uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select public.account_deletion_installation_status(p_account,p_device,p_proof)='deleted'
$$;

create or replace function public.process_account_deletions() returns void
language plpgsql security definer set search_path='' as $$
begin
  for i in 1..10 loop
    exit when not shoppingapp_deletion.finish_one();
  end loop;
  delete from shoppingapp_deletion.challenges where expires_at<=now() and requested_at<=now()-interval '1 minute';
  delete from shoppingapp_deletion.mail where expires_at<=now() or kind='reminder';
  update shoppingapp_deletion.tombstones set email_key=null
    where email_key is not null and completed_at + interval '24 hours' <= now();
  -- An older snapshot may still contain deprecated reminder records.
  -- No per-device acknowledgment tracking or periodic 90-day processing.
  delete from shoppingapp_deletion.reminders;
end;
$$;

create or replace function public.claim_account_deletion_mail(p_lease uuid) returns jsonb
language sql security definer set search_path = '' as $$
  with due as (
    select id from shoppingapp_deletion.mail where kind='code' and p_lease is not null and available_at<=now() and expires_at>now() and sending_started_at is null
      order by available_at,id limit 20 for update skip locked
  ), leased as (
    update shoppingapp_deletion.mail m set available_at=now() + interval '1 minute',lease_id=p_lease
      from due where m.id=due.id returning m.id,m.kind,m.email,m.code
  )
  select coalesce(jsonb_agg(to_jsonb(leased)), '[]'::jsonb) from leased
$$;

create or replace function public.reserve_account_deletion_reminder(p_job uuid,p_lease uuid)
returns boolean language sql security definer set search_path='' as $$
  select false
$$;
create or replace function public.retry_rejected_account_deletion_reminder(p_job uuid,p_lease uuid)
returns void language plpgsql security definer set search_path='' as $$
begin return; end;
$$;

create or replace function public.complete_account_deletion_mail(p_job uuid,p_lease uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from shoppingapp_deletion.mail where id=p_job and lease_id=p_lease and kind='code';
end;
$$;

-- Remove retained reminder addresses and acknowledgments, not installation
-- proofs. Keep deletion-code mail and the active challenge/cooldown intact.
delete from shoppingapp_deletion.mail where kind='reminder';
delete from shoppingapp_deletion.reminders;
update shoppingapp_deletion.devices set acknowledged_at=null where acknowledged_at is not null;
update shoppingapp_deletion.challenges set remind=false where remind;
-- Compatibility field only: new tombstones no longer get a 90-day lifecycle.
alter table shoppingapp_deletion.tombstones alter column review_at set default now();

-- Preserve 044's exact public access model and 042's service-only workers.
revoke execute on function public.acknowledge_account_deletion(uuid,uuid,uuid),
  public.acknowledge_account_deletion_installation(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.acknowledge_account_deletion_installation(uuid,uuid,uuid) to anon;
revoke execute on function public.request_account_deletion(boolean),
  public.confirm_account_deletion(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.request_account_deletion(boolean),public.confirm_account_deletion(uuid,text) to authenticated;
revoke execute on function public.process_account_deletions(),public.claim_account_deletion_mail(uuid),
  public.reserve_account_deletion_reminder(uuid,uuid),public.retry_rejected_account_deletion_reminder(uuid,uuid),
  public.complete_account_deletion_mail(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.process_account_deletions(),public.claim_account_deletion_mail(uuid),
  public.reserve_account_deletion_reminder(uuid,uuid),public.retry_rejected_account_deletion_reminder(uuid,uuid),
  public.complete_account_deletion_mail(uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;
