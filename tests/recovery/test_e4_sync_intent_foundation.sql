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
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,list_id,base_version,final_version,outcome,base_snapshot,final_snapshot,provenance)
 select actor,evidence_op,item,list_id,1,2,'deleted','{"version":1}','{"version":2,"deleted":true}','applied'
 from shoppingapp_sync.origin where owner_id=actor and marker=old_marker;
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

-- Rehearse the two candidate read contracts without activating the protocol.
-- Temporary grants are rolled back; actual application roles cannot call them yet.
begin;
do $$
begin
 if has_function_privilege('authenticated','public.capture_e4_list_origin_v2(uuid)','execute')
 or has_function_privilege('anon','public.capture_e4_list_origin_v2(uuid)','execute')
 or has_function_privilege('service_role','public.inspect_e4_list_intent_v2(uuid,uuid,uuid)','execute')
 or has_function_privilege('authenticated','public.inspect_e4_list_intent_v2(uuid,uuid,uuid)','execute')
 or has_schema_privilege('service_role','shoppingapp_sync','usage') then
   raise exception 'Candidate RPC or private schema exposed before cutover';
 end if;
end;
$$;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000011'),
 ('48000000-0000-4000-8000-000000000012');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000021','48000000-0000-4000-8000-000000000011','Origin API A'),
 ('48000000-0000-4000-8000-000000000022','48000000-0000-4000-8000-000000000012','Origin API B');
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000011',true);
grant execute on function public.capture_e4_list_origin_v2(uuid),
 public.inspect_e4_list_intent_v2(uuid,uuid,uuid) to authenticated;
set local role authenticated;
do $$
begin
 begin
   perform public.capture_e4_list_origin_v2('48000000-0000-4000-8000-000000000021');
   raise exception 'New read RPC allowed before cutover' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
end;
$$;
reset role;
update shoppingapp_sync.protocol set phase='v2' where singleton;
set local role authenticated;
do $$
declare
 own_list uuid := '48000000-0000-4000-8000-000000000021';
 foreign_list uuid := '48000000-0000-4000-8000-000000000022';
 snap jsonb;
 marker uuid;
 nonce uuid := gen_random_uuid();
 op uuid;
 receipt jsonb;
begin
 snap := public.capture_e4_list_origin_v2(own_list);
 marker := (snap->>'marker')::uuid;
 op := left(encode(sha256(convert_to('shoppingapp-list-v2:'||auth.uid()::text||':'||
    marker::text||':'||nonce::text,'UTF8')),'hex'),32)::uuid;
 if snap->>'owner_id' is distinct from auth.uid()::text
 or snap->>'list_id' is distinct from own_list::text
 or snap->'snapshot'->>'name' is distinct from 'Origin API A'
 or public.capture_e4_list_origin_v2(own_list) is distinct from snap then
   raise exception 'Incoherent capture envelope';
 end if;
 receipt := public.inspect_e4_list_intent_v2(marker,op,nonce);
 if receipt->>'state' is distinct from 'unknown' or receipt ? 'effects' then
   raise exception 'Absent receipt falsely reports zero effects';
 end if;
 perform set_config('test.sync_marker',marker::text,true);
 perform set_config('test.sync_nonce',nonce::text,true);
 perform set_config('test.sync_op',op::text,true);
 begin
   perform public.capture_e4_list_origin_v2(foreign_list);
   raise exception 'Foreign list capture accepted' using errcode='XX000';
 exception when insufficient_privilege then null;
 end;
end;
$$;
reset role;
do $$
declare
 marker uuid := current_setting('test.sync_marker')::uuid;
 nonce uuid := current_setting('test.sync_nonce')::uuid;
 op uuid := current_setting('test.sync_op')::uuid;
begin
 if exists(select from shoppingapp_sync.intent where operation_id=op) then
   raise exception 'Inspection created an intent';
 end if;
 perform shoppingapp_sync.cancel_zero_effect(marker,op,jsonb_build_object('nonce',nonce));
end;
$$;
set local role authenticated;
do $$
declare
 marker uuid := current_setting('test.sync_marker')::uuid;
 nonce uuid := current_setting('test.sync_nonce')::uuid;
 op uuid := current_setting('test.sync_op')::uuid;
 receipt jsonb;
begin
 receipt := public.inspect_e4_list_intent_v2(marker,op,nonce);
 if receipt->>'state' is distinct from 'cancelled' or receipt->>'effects' is distinct from '0' then
   raise exception 'Cancellation receipt missing';
 end if;
 perform set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000012',true);
 begin
   perform public.inspect_e4_list_intent_v2(marker,op,nonce);
   raise exception 'Foreign operation accepted' using errcode='XX000';
 exception when invalid_parameter_value then null;
 end;
 -- Even a correctly computed key for this other account reveals no A data.
 op := left(encode(sha256(convert_to('shoppingapp-list-v2:'||auth.uid()::text||':'||
    marker::text||':'||nonce::text,'UTF8')),'hex'),32)::uuid;
 receipt := public.inspect_e4_list_intent_v2(marker,op,nonce);
 if receipt->>'state' is distinct from 'unknown' or receipt ? 'effects' then
   raise exception 'Cross-account evidence disclosed';
 end if;
end;
$$;
reset role;
rollback;

-- Rehearse the switch without changing production or persisting activation.
-- Keep the old EXECUTE grants in this fixture to prove the body guard itself.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000041');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000042','48000000-0000-4000-8000-000000000041','Old source'),
 ('48000000-0000-4000-8000-000000000043','48000000-0000-4000-8000-000000000041','Old target');
insert into public.shopping_items(id,list_id,name,purchased) values
 ('48000000-0000-4000-8000-000000000044','48000000-0000-4000-8000-000000000042','Purchase',true);
update shoppingapp_sync.protocol set phase='v2' where singleton;
do $$
begin
 begin
   update shoppingapp_sync.protocol set phase='legacy' where singleton;
   raise exception 'Cutover downgrade accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
end;
$$;
set local role authenticated;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000041',true);
do $$
begin
 begin
   perform public.complete_e4_list(gen_random_uuid(),'48000000-0000-4000-8000-000000000042',0,'all_purchased');
   raise exception 'Legacy completion passed cutover' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 begin
   perform public.merge_e4_personal_lists(gen_random_uuid(),'48000000-0000-4000-8000-000000000042',
     '48000000-0000-4000-8000-000000000043',0,0,
     '[{"id":"48000000-0000-4000-8000-000000000044","name":"Purchase","purchased":true}]');
   raise exception 'Legacy merge passed cutover' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
end;
$$;
reset role;
do $$
begin
 if (select count(*) from public.shopping_lists where owner_id='48000000-0000-4000-8000-000000000041' and deleted_at is null)<>2
 or not exists(select from public.shopping_items where id='48000000-0000-4000-8000-000000000044' and deleted_at is null)
 or exists(select from public.e4_archive_completions where owner_id='48000000-0000-4000-8000-000000000041')
 or exists(select from public.e4_completion_receipts where owner_id='48000000-0000-4000-8000-000000000041')
 or exists(select from public.e4_list_operations where actor_id='48000000-0000-4000-8000-000000000041') then
   raise exception 'Rejected legacy RPC left domain effects';
 end if;
end;
$$;
rollback;

-- Both origin scopes for merge must come from the same atomic capture and
-- each remains bound to its own list. Reversing the arguments changes roles,
-- not the acquisition order or the provenance.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000061'),
 ('48000000-0000-4000-8000-000000000062');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000063','48000000-0000-4000-8000-000000000061','Pair A'),
 ('48000000-0000-4000-8000-000000000064','48000000-0000-4000-8000-000000000061','Pair B'),
 ('48000000-0000-4000-8000-000000000065','48000000-0000-4000-8000-000000000062','Foreign');
insert into public.shopping_items(id,list_id,name,created_at) values
 ('48000000-0000-4000-8000-000000000066','48000000-0000-4000-8000-000000000063','Milk','2026-11-28T00:00:00Z');
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000061',true);
do $$
begin
 if has_function_privilege('authenticated','public.capture_e4_merge_origins_v2(uuid,uuid)','execute')
 or has_function_privilege('anon','public.capture_e4_merge_origins_v2(uuid,uuid)','execute')
 or has_function_privilege('service_role','public.capture_e4_merge_origins_v2(uuid,uuid)','execute')
 or has_function_privilege('authenticated','shoppingapp_sync.require_fresh_origin(uuid,uuid)','execute')
 then raise exception 'Pair API exposed before cutover'; end if;
end;
$$;
update shoppingapp_sync.protocol set phase='v2' where singleton;
grant execute on function public.capture_e4_merge_origins_v2(uuid,uuid) to authenticated;
set local role authenticated;
do $$
declare
 a uuid := '48000000-0000-4000-8000-000000000063';
 b uuid := '48000000-0000-4000-8000-000000000064';
 foreign_list uuid := '48000000-0000-4000-8000-000000000065';
 pair jsonb;
 reversed jsonb;
begin
 pair := public.capture_e4_merge_origins_v2(a,b);
 reversed := public.capture_e4_merge_origins_v2(b,a);
 if pair->'source'->>'list_id' is distinct from a::text
 or pair->'target'->>'list_id' is distinct from b::text
 or pair->'source'->>'owner_id' is distinct from auth.uid()::text
 or pair->'target'->>'owner_id' is distinct from auth.uid()::text
 or pair->'source' is distinct from reversed->'target'
 or pair->'target' is distinct from reversed->'source'
 or (pair->'source'->'snapshot'->'items'->0->>'created_at')::timestamptz is distinct from '2026-11-28T00:00:00Z'::timestamptz
 or pair->'source'->>'marker' is not distinct from pair->'target'->>'marker'
 then raise exception 'Incorrect pair provenance'; end if;
 perform set_config('test.pair_source',pair->'source'->>'marker',true);
 perform set_config('test.pair_target',pair->'target'->>'marker',true);
 begin
   perform public.capture_e4_merge_origins_v2(a,foreign_list);
   raise exception 'Foreign merge origin accepted' using errcode='XX000';
 exception when insufficient_privilege then null;
 end;
 begin
   perform public.capture_e4_merge_origins_v2(a,a);
   raise exception 'Identical merge scope accepted' using errcode='XX000';
 exception when invalid_parameter_value then null;
 end;
end;
$$;
reset role;
do $$
declare
 a uuid := '48000000-0000-4000-8000-000000000063';
 b uuid := '48000000-0000-4000-8000-000000000064';
 ma uuid := current_setting('test.pair_source')::uuid;
 mb uuid := current_setting('test.pair_target')::uuid;
begin
 if (shoppingapp_sync.require_fresh_origin(ma,a)).list_id is distinct from a
 or (shoppingapp_sync.require_fresh_origin(mb,b)).list_id is distinct from b then
   raise exception 'Valid origin scope rejected';
 end if;
 begin
   perform shoppingapp_sync.require_fresh_origin(ma,b);
   raise exception 'Origin accepted for different list' using errcode='XX000';
 exception when insufficient_privilege then null;
 end;
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days'
 where owner_id=auth.uid() and marker=mb;
 begin
   perform shoppingapp_sync.require_fresh_origin(mb,b);
   raise exception 'Expired target origin accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm<>'Origin expired; reconciliation required' then raise; end if;
 end;
 if (shoppingapp_sync.require_fresh_origin(ma,a)).marker is distinct from ma then
   raise exception 'Independent source origin changed';
 end if;
end;
$$;
rollback;
