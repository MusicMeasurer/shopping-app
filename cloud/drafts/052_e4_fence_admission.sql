-- A5: admission of new permanent execution fences only. No API grants,
-- phase switch, cron or expiry of existing proofs. Install with fence RPC closed.
begin;
lock table shoppingapp_sync.intent_fence in share row exclusive mode;
do $$
begin
 if exists(select from unnest(array['anon','authenticated','service_role']) r
   where has_function_privilege(r,'public.fence_e4_list_intent_v2(uuid,uuid,jsonb)','execute'))
 then raise exception 'Fence RPC must remain closed during admission installation'; end if;
end;
$$;

-- Initial pilot budget: 8000 * 512 B = 4,096,000 B logical allowance
-- (observed ~174.49 B/key, before bloat). The regular limits leave bounded
-- capacity for old nonterminal intents that still have server evidence.
create table shoppingapp_sync.fence_admission (
 singleton boolean primary key default true check(singleton),
 total_regular integer not null default 7000,
 total_limit integer not null default 8000,
 owner_regular integer not null default 200,
 owner_limit integer not null default 250,
 day_regular integer not null default 20,
 day_limit integer not null default 25,
 used_count bigint not null check(used_count>=0),
 check(0<day_regular and day_regular<=day_limit and day_limit<=owner_limit
   and day_regular<=owner_regular and 0<owner_regular and owner_regular<=owner_limit
   and owner_regular<=total_regular and owner_limit<=total_limit
   and total_regular<=total_limit)
);
alter table shoppingapp_sync.fence_admission enable row level security;
revoke all on shoppingapp_sync.fence_admission from public,anon,authenticated,service_role;
insert into shoppingapp_sync.fence_admission(used_count)
 select count(*) from shoppingapp_sync.intent_fence;

-- The existing RPC has already locked account, protocol, retention,
-- operation and its domain lists. Only actual NEW rows take this final,
-- short global lock. AFTER INSERT also avoids counting ON CONFLICT no-ops.
-- Counts of owner rows include this inserted row. READ COMMITTED and the
-- lock make the checks see committed competing inserts; rejection rolls
-- back both the new fence and any counter changes.
create function shoppingapp_sync.admit_new_fence() returns trigger
language plpgsql security definer set search_path='' as $$
declare
 policy shoppingapp_sync.fence_admission;
 owner_count bigint;
 day_count bigint;
 verified boolean;
 rate_boundary timestamptz;
begin
 if current_setting('transaction_isolation')<>'read committed' then
   raise exception 'Fence admission requires READ COMMITTED' using errcode='0A000';
 end if;
 select * into strict policy from shoppingapp_sync.fence_admission where singleton for update;
 -- Reserve only for an existing nonterminal intent, not for a client
 -- assertion or an origin alone. The fence RPC has validated immutable
 -- payload and expiry and holds the original operation lock.
 select exists(select from shoppingapp_sync.intent
   where owner_id=new.owner_id and operation_id=new.operation_id and terminal_at is null)
 into verified;
 if policy.used_count >= (case when verified then policy.total_limit else policy.total_regular end)
 then raise exception 'Fence global capacity exhausted' using errcode='54000'; end if;
 rate_boundary:=clock_timestamp()-interval '24 hours';
 select count(*),count(*) filter(where fenced_at>rate_boundary)
 into owner_count,day_count from shoppingapp_sync.intent_fence where owner_id=new.owner_id;
 if owner_count > (case when verified then policy.owner_limit else policy.owner_regular end)
 then raise exception 'Fence account capacity exhausted' using errcode='54000'; end if;
 if day_count > (case when verified then policy.day_limit else policy.day_regular end)
 then raise exception 'Fence account rate exhausted' using errcode='54000'; end if;
 update shoppingapp_sync.fence_admission set used_count=used_count+1 where singleton;
 return null;
end;
$$;
revoke all on function shoppingapp_sync.admit_new_fence() from public,anon,authenticated,service_role;
create trigger sync_fence_admission after insert on shoppingapp_sync.intent_fence
 for each row execute function shoppingapp_sync.admit_new_fence();

-- Auth account deletion cascades to its own fences. Count only rows
-- actually removed, atomically in that same transaction. No routine GC of
-- fences and no public reset. The trigger owner may update private state
-- even when an administrative Auth deletion is executed by a different role.
create function shoppingapp_sync.release_fence_capacity() returns trigger
language plpgsql security definer set search_path='' as $$
declare removed bigint;
begin
 select count(*) into removed from removed_fences;
 if removed=0 then return null; end if;
 update shoppingapp_sync.fence_admission set used_count=used_count-removed
 where singleton and used_count>=removed;
 if not found then raise exception 'Fence capacity counter inconsistent' using errcode='55000'; end if;
 return null;
end;
$$;
revoke all on function shoppingapp_sync.release_fence_capacity() from public,anon,authenticated,service_role;
create trigger sync_fence_capacity_release after delete on shoppingapp_sync.intent_fence
 referencing old table as removed_fences for each statement execute function shoppingapp_sync.release_fence_capacity();

-- Administrative read-only signal. Count/physical size are deliberately
-- not scanned in the normal RPC. The physical estimate is not a disk/WAL
-- ceiling; investigate drift, churn and DB headroom before raising limits.
create function shoppingapp_sync.fence_capacity_status() returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('used_count',p.used_count,'actual_count',s.actual_count,
   'total_regular',p.total_regular,'total_limit',p.total_limit,
   'owner_regular',p.owner_regular,'owner_limit',p.owner_limit,
   'day_regular',p.day_regular,'day_limit',p.day_limit,
   'relation_bytes',pg_total_relation_size('shoppingapp_sync.intent_fence'),
   'policy_bytes',pg_total_relation_size('shoppingapp_sync.fence_admission'),
   'largest_owner',s.largest_owner,
   'warning',p.used_count<>s.actual_count or p.used_count*5>=p.total_regular::bigint*4
     or s.largest_owner*5>=p.owner_regular::bigint*4
     or pg_total_relation_size('shoppingapp_sync.intent_fence')>=4096000)
 from shoppingapp_sync.fence_admission p cross join lateral(
   select coalesce(sum(n),0)::bigint actual_count,coalesce(max(n),0)::bigint largest_owner
   from (select count(*) n from shoppingapp_sync.intent_fence group by owner_id) owners
 ) s where p.singleton;
$$;
revoke all on function shoppingapp_sync.fence_capacity_status() from public,anon,authenticated,service_role;

commit;
