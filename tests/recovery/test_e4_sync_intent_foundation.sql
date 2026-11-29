-- Run as fixture owner after 047/048 in disposable PostgreSQL only.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000001');
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000001',true);
-- Simulate a mature installation with the previous daily GC 48 hours ago.
delete from shoppingapp_sync.retention;
insert into shoppingapp_sync.retention(complete_since) values (now()-interval '92 days');
do $$
declare
 actor uuid := auth.uid();
 origin_id uuid;
 list_id uuid := gen_random_uuid();
 snap shoppingapp_sync.origin;
 nonce uuid := gen_random_uuid();
 op uuid;
 body jsonb := jsonb_build_object('nonce',nonce);
 state_row shoppingapp_sync.intent;
begin
 if has_schema_privilege('authenticated','shoppingapp_sync','usage') then
   raise exception 'Private schema exposed';
 end if;
 insert into public.shopping_lists(id,owner_id,name) values(list_id,actor,'048 snapshot fixture');
 snap := shoppingapp_sync.capture_list(list_id);
 origin_id := snap.marker;
 if snap.snapshot->'items' is distinct from '[]'::jsonb
    or (shoppingapp_sync.capture_list(list_id)).marker is distinct from origin_id then
   raise exception 'Stable origin capture failed';
 end if;
 op := shoppingapp_sync.operation_key(actor,origin_id,nonce);
 state_row := shoppingapp_sync.cancel_zero_effect(origin_id,op,body);
 if state_row.state is distinct from 'cancelled' then raise exception 'Cancellation missing'; end if;
 state_row := shoppingapp_sync.lock_intent(origin_id,op,body);
 if state_row.state is distinct from 'cancelled' then raise exception 'Late apply escaped cancellation'; end if;
 begin
   perform shoppingapp_sync.lock_intent(origin_id,op,body || '{"changed":true}'::jsonb);
   raise exception 'Changed immutable payload accepted' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm <> 'Immutable operation mismatch' then raise; end if;
 end;
 update shoppingapp_sync.origin set issued_at=now()-interval '91 days' where marker=origin_id;
 if exists(select from shoppingapp_sync.retention where complete_since>=now()-interval '91 days') then
   raise exception 'Invalid time-boundary fixture';
 end if;
 update shoppingapp_sync.retention set days=180 where singleton;
 if not exists (select from shoppingapp_sync.retention where complete_since >= now()-interval '90 days') then
   raise exception 'Retention extension moved the boundary backwards';
 end if;
 update shoppingapp_sync.intent set terminal_at=now()-interval '91 days' where operation_id=op;
 perform shoppingapp_sync.collect();
 if exists(select from shoppingapp_sync.origin where marker=origin_id) then raise exception 'Expired origin retained'; end if;
 begin
   perform shoppingapp_sync.lock_intent(origin_id,op,body);
   raise exception 'Expired origin accepted' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm <> 'Origin unavailable' then raise; end if;
 end;
end;
$$;
rollback;

begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000003');
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000003',true);
do $$
declare
 actor uuid := auth.uid();
 old_marker uuid; active_marker uuid;
 evidence_op uuid := gen_random_uuid();
 active_op uuid := gen_random_uuid();
 item uuid := gen_random_uuid();
begin
 insert into shoppingapp_sync.origin(owner_id,list_id,snapshot,issued_at)
 values(actor,gen_random_uuid(),'{}',now()-interval '100 days') returning marker into old_marker;
 insert into shoppingapp_sync.origin(owner_id,list_id,snapshot)
 values(actor,gen_random_uuid(),'{}') returning marker into active_marker;
 insert into shoppingapp_sync.intent(owner_id,operation_id,marker,payload,state,effects,terminal_at)
 values(actor,evidence_op,old_marker,'{}','done',1,now()-interval '99 days');
 insert into shoppingapp_sync.intent(owner_id,operation_id,marker,payload,state,effects)
 values(actor,active_op,active_marker,'{}','partial',1);
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,base_version,final_version,outcome)
 values(actor,evidence_op,item,1,2,'deleted');
 insert into shoppingapp_sync.evidence_dependency values(actor,active_op,evidence_op,item);
 perform shoppingapp_sync.collect();
 if not exists(select from shoppingapp_sync.object_result where owner_id=actor and operation_id=evidence_op)
 then raise exception 'Live dependency lost its evidence'; end if;
 delete from shoppingapp_sync.evidence_dependency where owner_id=actor and operation_id=active_op;
 perform shoppingapp_sync.collect();
 if exists(select from shoppingapp_sync.origin where owner_id=actor and marker=old_marker)
 then raise exception 'Released evidence was not collected'; end if;
 delete from auth.users where id=actor;
 if exists(select from shoppingapp_sync.intent where owner_id=actor)
 then raise exception 'Account cleanup left private intents'; end if;
end;
$$;
rollback;
