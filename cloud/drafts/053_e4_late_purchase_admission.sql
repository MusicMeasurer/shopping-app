-- Closed 053: limit NEW late purchase receipts, including equivalent no-op
-- results. Existing immutable receipt replay never inserts a row. Do not
-- change 051 or 052, grant API access, expire evidence or switch protocol.
begin;
lock table shoppingapp_sync.late_purchase_receipt in share row exclusive mode;
do $$
begin
 if exists(select from unnest(array['anon','authenticated','service_role']) r
  where has_function_privilege(r,'public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)','execute'))
 then raise exception 'Late purchase RPC must remain closed during admission installation'; end if;
end;
$$;
-- Existing rows (if any) conservatively occupy the current rolling window.
alter table shoppingapp_sync.late_purchase_receipt
 add column recorded_at timestamptz not null default clock_timestamp();
-- Initial agreed pilot limits; 2 KiB/operation => 16,384,000 B logical
-- allowance for all three ledgers, not a physical storage/WAL ceiling.
create table shoppingapp_sync.late_purchase_admission (
 singleton boolean primary key default true check(singleton),
 total_limit integer not null default 8000,
 owner_limit integer not null default 500,
 day_limit integer not null default 100,
 used_count bigint not null check(used_count>=0),
 check(0<day_limit and day_limit<=owner_limit and owner_limit<=total_limit)
);
alter table shoppingapp_sync.late_purchase_admission enable row level security;
revoke all on shoppingapp_sync.late_purchase_admission from public,anon,authenticated,service_role;
insert into shoppingapp_sync.late_purchase_admission(used_count)
 select count(*) from shoppingapp_sync.late_purchase_receipt;

-- 051 holds account/protocol/operation/list locks before INSERT. The
-- final global policy lock serializes new admission. AFTER INSERT is
-- intentional: any denial rolls back item, feed, ledger AND new receipt.
create function shoppingapp_sync.admit_new_late_purchase() returns trigger
language plpgsql security definer set search_path='' as $$
declare
 policy shoppingapp_sync.late_purchase_admission;
 owner_count bigint;
 day_count bigint;
 rate_boundary timestamptz;
begin
 if current_setting('transaction_isolation')<>'read committed' then
   raise exception 'Late purchase admission requires READ COMMITTED' using errcode='0A000';
 end if;
 select * into strict policy from shoppingapp_sync.late_purchase_admission where singleton for update;
 if policy.used_count>=policy.total_limit then
   raise exception 'Late purchase global capacity exhausted' using errcode='54000'; end if;
 rate_boundary:=clock_timestamp()-interval '24 hours';
 select count(*),count(*) filter(where recorded_at>rate_boundary)
 into owner_count,day_count from shoppingapp_sync.late_purchase_receipt where owner_id=new.owner_id;
 if owner_count>policy.owner_limit then
   raise exception 'Late purchase account capacity exhausted' using errcode='54000'; end if;
 if day_count>policy.day_limit then
   raise exception 'Late purchase account rate exhausted' using errcode='54000'; end if;
 update shoppingapp_sync.late_purchase_admission set used_count=used_count+1 where singleton;
 return null;
end;
$$;
revoke all on function shoppingapp_sync.admit_new_late_purchase() from public,anon,authenticated,service_role;
create trigger sync_late_purchase_admission after insert on shoppingapp_sync.late_purchase_receipt
 for each row execute function shoppingapp_sync.admit_new_late_purchase();

create function shoppingapp_sync.release_late_purchase_capacity() returns trigger
language plpgsql security definer set search_path='' as $$
declare removed bigint;
begin
 select count(*) into removed from removed_receipts;
 if removed=0 then return null; end if;
 update shoppingapp_sync.late_purchase_admission set used_count=used_count-removed
 where singleton and used_count>=removed;
 if not found then raise exception 'Late purchase capacity counter inconsistent' using errcode='55000'; end if;
 return null;
end;
$$;
revoke all on function shoppingapp_sync.release_late_purchase_capacity() from public,anon,authenticated,service_role;
create trigger sync_late_purchase_capacity_release after delete on shoppingapp_sync.late_purchase_receipt
 referencing old table as removed_receipts for each statement execute function shoppingapp_sync.release_late_purchase_capacity();

create function shoppingapp_sync.late_purchase_capacity_status() returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('used_count',p.used_count,'actual_count',s.actual_count,
   'total_limit',p.total_limit,'owner_limit',p.owner_limit,'day_limit',p.day_limit,
   'receipt_bytes',pg_total_relation_size('shoppingapp_sync.late_purchase_receipt'),
   'policy_bytes',pg_total_relation_size('shoppingapp_sync.late_purchase_admission'),
   'ordinary_ledger_bytes',pg_total_relation_size('public.item_operations'),
   'list_ledger_bytes',pg_total_relation_size('public.e4_list_operations'),
   'largest_owner',s.largest_owner,
   'warning',p.used_count<>s.actual_count or p.used_count*5>=p.total_limit::bigint*4
     or s.largest_owner*5>=p.owner_limit::bigint*4
     or pg_total_relation_size('shoppingapp_sync.late_purchase_receipt')>=16384000)
 from shoppingapp_sync.late_purchase_admission p cross join lateral(
   select coalesce(sum(n),0)::bigint actual_count,coalesce(max(n),0)::bigint largest_owner
   from (select count(*) n from shoppingapp_sync.late_purchase_receipt group by owner_id) owners
 ) s where p.singleton;
$$;
revoke all on function shoppingapp_sync.late_purchase_capacity_status() from public,anon,authenticated,service_role;
commit;
