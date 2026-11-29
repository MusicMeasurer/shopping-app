-- 048: real ordinary RPC effects, dependency pinning, replay, and collection.
-- Disposable SQL only. Never invoke against a hosted database.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000071'),
 ('48000000-0000-4000-8000-000000000072');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000073','48000000-0000-4000-8000-000000000071','Effect A'),
 ('48000000-0000-4000-8000-000000000074','48000000-0000-4000-8000-000000000071','Effect independent'),
 ('48000000-0000-4000-8000-000000000075','48000000-0000-4000-8000-000000000072','Effect B');
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000071',true);
update shoppingapp_sync.protocol set phase='v2' where singleton;
do $$
declare
 actor uuid := auth.uid();
 l uuid := '48000000-0000-4000-8000-000000000073';
 other uuid := '48000000-0000-4000-8000-000000000074';
 foreign_list uuid := '48000000-0000-4000-8000-000000000075';
 foreign_actor uuid := '48000000-0000-4000-8000-000000000072';
 i uuid := gen_random_uuid();
 j uuid := gen_random_uuid();
 k uuid := gen_random_uuid();
 a uuid := gen_random_uuid();
 e uuid := gen_random_uuid();
 mark uuid := gen_random_uuid();
 del uuid := gen_random_uuid();
 unrelated uuid := gen_random_uuid();
 foreign_op uuid := gen_random_uuid();
 foreign_marker uuid;
 foreign_nonce uuid := gen_random_uuid();
 foreign_body jsonb;
 foreign_intent uuid;
 cancelled uuid := gen_random_uuid();
 nonce uuid := gen_random_uuid();
 op uuid;
 marker uuid;
 body jsonb;
 r jsonb;
 proof jsonb;
 saved shoppingapp_sync.item_effect;
 created timestamptz := '2026-11-28T00:00:00Z';
 invalid_steps jsonb;
 bad_nonce uuid;
 bad_body jsonb;
 bad_op uuid;
begin
 if has_schema_privilege('authenticated','shoppingapp_sync','usage')
 or has_table_privilege('authenticated','shoppingapp_sync.item_effect','insert')
 or has_function_privilege('authenticated','shoppingapp_sync.record_item_effect(uuid,uuid,uuid,text,bigint,bigint,bigint)','execute')
 or has_function_privilege('service_role','shoppingapp_sync.pin_item_chain(uuid,uuid,jsonb,uuid)','execute')
 then raise exception 'Effect proof writable by API role'; end if;
 marker := (shoppingapp_sync.capture_list(l)).marker;
 perform set_config('request.jwt.claim.sub',foreign_actor::text,true);
 foreign_marker := (shoppingapp_sync.capture_list(foreign_list)).marker;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 set local role authenticated;
 r := public.add_e4_ordered_item(a,l,i,'Milk',false,2,'l',created);
 if r->>'item_version' is distinct from '1' then raise exception 'Unexpected add version'; end if;
 perform public.apply_e4_item_change(e,l,'update',i,'Milk edited',false,1,3,'l');
 r := public.push_e4_account_changes(actor,jsonb_build_array(jsonb_build_object(
   'operation_id',mark,'list_id',l,'item_id',i,'kind','update','name','Milk edited',
   'purchased',true,'expected_version',2)));
 if r->0->'receipt'->>'item_version' is distinct from '3' then raise exception 'Batch mark failed'; end if;
 perform public.apply_item_change(unrelated,other,'add',j,'Other',false,null);
 perform public.cancel_e4_item_delete(gen_random_uuid(),jsonb_build_object(
   'operation_id',cancelled,'list_id',l,'item_id',i,'kind','delete','expected_version',3));
 perform set_config('request.jwt.claim.sub',foreign_actor::text,true);
 perform public.apply_item_change(foreign_op,foreign_list,'add',k,'Foreign',false,null);
 perform set_config('request.jwt.claim.sub',actor::text,true);
 reset role;

 select * into strict saved from shoppingapp_sync.item_effect where owner_id=actor and effect_operation_id=e;
 if saved.before_version<>1 or saved.after_version<>2 or saved.snapshot->>'purchased'<>'false'
 or (saved.snapshot->>'quantity')::numeric<>3 or saved.snapshot->>'unit'<>'l'
 or saved.snapshot->>'name'<>'Milk edited' or (saved.snapshot->>'created_at')::timestamptz<>created
 then raise exception 'Actual server edit snapshot not preserved'; end if;
 if exists(select from shoppingapp_sync.item_effect where owner_id=actor and effect_operation_id=cancelled)
 then raise exception 'Cancellation fence became a fictitious effect'; end if;
 body := jsonb_build_object('nonce',nonce,'item_dependencies',jsonb_build_object(i::text,jsonb_build_array(a,e,mark)));
 op := shoppingapp_sync.operation_key(actor,marker,nonce);
 proof := shoppingapp_sync.pin_item_chain(marker,op,body,i);
 if proof->>'version' is distinct from '3' or proof->>'purchased' is distinct from 'true'
 or (proof->>'quantity')::numeric is distinct from 3::numeric
 or (select count(*) from shoppingapp_sync.item_effect_dependency where owner_id=actor and operation_id=op)<>3
 then raise exception 'Actual dependency chain not proven'; end if;
 if shoppingapp_sync.pin_item_chain(marker,op,body,i) is distinct from proof then
   raise exception 'Dependency replay changed proof';
 end if;

 -- Missing, skipped, reversed, foreign and cancelled steps must not claim
 -- a durable intent or leave a partial dependency pin.
 for invalid_steps in select value from jsonb_array_elements(jsonb_build_array(
   jsonb_build_array(a,mark),jsonb_build_array(e,a),jsonb_build_array(a,e,gen_random_uuid()),
   jsonb_build_array(unrelated),jsonb_build_array(foreign_op),jsonb_build_array(a,e,mark,cancelled)
 )) loop
   bad_nonce := gen_random_uuid();
   bad_body := jsonb_build_object('nonce',bad_nonce,'item_dependencies',jsonb_build_object(i::text,invalid_steps));
   bad_op := shoppingapp_sync.operation_key(actor,marker,bad_nonce);
   begin
     perform shoppingapp_sync.pin_item_chain(marker,bad_op,bad_body,i);
     raise exception 'Invalid dependency chain accepted' using errcode='XX000';
   exception when object_not_in_prerequisite_state then
     if sqlerrm<>'Item dependency not proven; reconciliation required' then raise; end if;
   end;
   if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=bad_op)
   then raise exception 'Rejected dependency left an intent'; end if;
 end loop;
 -- A later actual deletion does not change the pinned historic snapshot.
 set local role authenticated;
 perform public.apply_item_change(del,l,'delete',i,null,null,3);
 perform public.add_e4_ordered_item(a,l,i,'Milk',false,2,'l',created);
 reset role;
 if shoppingapp_sync.pin_item_chain(marker,op,body,i) is distinct from proof
 or not exists(select from shoppingapp_sync.item_effect where owner_id=actor and effect_operation_id=del
     and before_version=3 and after_version=4 and snapshot->>'deleted'='true')
 or (select count(*) from shoppingapp_sync.item_effect where owner_id=actor and effect_operation_id=a)<>1
 then raise exception 'Later mutation or replay changed historic proof'; end if;
 -- Age evidence only after binding the chain; pinned proof must survive GC.
 update shoppingapp_sync.item_effect set recorded_at=now()-interval '100 days' where owner_id=actor;
 perform shoppingapp_sync.collect();
 if (select count(*) from shoppingapp_sync.item_effect where owner_id=actor)<>3
 or not exists(select from shoppingapp_sync.item_effect where owner_id=foreign_actor and effect_operation_id=foreign_op)
 then raise exception 'Collector lost pinned evidence or touched another fresh account'; end if;
 perform shoppingapp_sync.cancel_zero_effect(marker,op,body);
 perform shoppingapp_sync.collect();
 if exists(select from shoppingapp_sync.item_effect where owner_id=actor) then
   raise exception 'Released old effect evidence was retained'; end if;
 -- Old receipt survives, but its replay must not manufacture a new proof.
 set local role authenticated;
 perform public.add_e4_ordered_item(a,l,i,'Milk',false,2,'l',created);
 reset role;
 if exists(select from shoppingapp_sync.item_effect where owner_id=actor) then
   raise exception 'Old receipt replay regenerated evidence'; end if;
 -- Leave an actual pinned dependency in B to exercise cascading cleanup
 -- of the intent, origin, effect and the interposed deferred FK.
 perform set_config('request.jwt.claim.sub',foreign_actor::text,true);
 foreign_body := jsonb_build_object('nonce',foreign_nonce,'item_dependencies',
   jsonb_build_object(k::text,jsonb_build_array(foreign_op)));
 foreign_intent := shoppingapp_sync.operation_key(foreign_actor,foreign_marker,foreign_nonce);
 perform shoppingapp_sync.pin_item_chain(foreign_marker,foreign_intent,foreign_body,k);
 if not exists(select from shoppingapp_sync.item_effect_dependency
    where owner_id=foreign_actor and operation_id=foreign_intent)
 then raise exception 'Missing account deletion dependency fixture'; end if;
 perform set_config('request.jwt.claim.sub',actor::text,true);
end;
$$;
-- Complete the same deletion worker path as production, not a raw Auth
-- delete (personal lists must be removed before the Auth FK can cascade).
insert into shoppingapp_deletion.tombstones(account_id)
 values ('48000000-0000-4000-8000-000000000072');
select shoppingapp_deletion.finish_one();
set constraints all immediate;
do $$
begin
 if exists(select from auth.users where id='48000000-0000-4000-8000-000000000072')
 or exists(select from shoppingapp_sync.item_effect where owner_id='48000000-0000-4000-8000-000000000072')
 or exists(select from shoppingapp_sync.item_effect_dependency where owner_id='48000000-0000-4000-8000-000000000072')
 or exists(select from shoppingapp_sync.intent where owner_id='48000000-0000-4000-8000-000000000072')
 or exists(select from shoppingapp_sync.origin where owner_id='48000000-0000-4000-8000-000000000072')
 or not exists(select from auth.users where id='48000000-0000-4000-8000-000000000071')
 then raise exception 'Account cleanup failed or touched another account'; end if;
end;
$$;
rollback;
