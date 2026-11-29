-- Scoped merge envelope, exact replay, target chain and GC. Disposable only.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000081'),
 ('48000000-0000-4000-8000-000000000082');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000083','48000000-0000-4000-8000-000000000081','Scope A'),
 ('48000000-0000-4000-8000-000000000084','48000000-0000-4000-8000-000000000081','Scope B'),
 ('48000000-0000-4000-8000-000000000085','48000000-0000-4000-8000-000000000081','Scope C'),
 ('48000000-0000-4000-8000-000000000086','48000000-0000-4000-8000-000000000082','Foreign');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000081',true);
do $$
declare
 actor uuid := auth.uid();
 a uuid := '48000000-0000-4000-8000-000000000083';
 b uuid := '48000000-0000-4000-8000-000000000084';
 c uuid := '48000000-0000-4000-8000-000000000085';
 f uuid := '48000000-0000-4000-8000-000000000086';
 ma uuid;
 mb uuid;
 mc uuid;
 mf uuid;
 ia uuid := gen_random_uuid();
 ib uuid := gen_random_uuid();
 ea uuid := gen_random_uuid();
 eb uuid := gen_random_uuid();
 edit_b uuid := gen_random_uuid();
 nonce uuid := gen_random_uuid();
 op uuid;
 payload jsonb;
 bad jsonb;
 candidate_nonce uuid;
 candidate_op uuid;
 r shoppingapp_sync.intent;
 proof jsonb;
 prepared jsonb;
 unchanged uuid := gen_random_uuid();
 removed uuid := gen_random_uuid();
 remove_op uuid := gen_random_uuid();
begin
 if has_table_privilege('authenticated','shoppingapp_sync.intent_target','insert')
 or has_function_privilege('authenticated','shoppingapp_sync.lock_scoped_intent(uuid,uuid,jsonb)','execute')
 or has_function_privilege('service_role','shoppingapp_sync.pin_scoped_item_chain(uuid,uuid,jsonb,uuid,uuid)','execute')
 or has_function_privilege('authenticated','shoppingapp_sync.prepare_scoped_intent(uuid,uuid,jsonb)','execute')
 then raise exception 'Scoped internal API exposed'; end if;
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),a,'add',unchanged,'Unchanged',false,null);
 perform public.apply_item_change(gen_random_uuid(),b,'add',removed,'Remove later',false,null);
 reset role;
 ma := (shoppingapp_sync.capture_list(a)).marker;
 mb := (shoppingapp_sync.capture_list(b)).marker;
 mc := (shoppingapp_sync.capture_list(c)).marker;
 perform set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000082',true);
 mf := (shoppingapp_sync.capture_list(f)).marker;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 set local role authenticated;
 perform public.apply_item_change(ea,a,'add',ia,'A',false,null);
 perform public.apply_item_change(eb,b,'add',ib,'B',false,null);
 perform public.apply_e4_item_change(edit_b,b,'update',ib,'B edited',true,1,3,'l');
 perform public.apply_item_change(remove_op,b,'delete',removed,null,null,1);
 reset role;
 payload := jsonb_build_object('nonce',nonce,'mode','merge',
   'source',jsonb_build_object('list_id',a,'marker',ma),
   'target',jsonb_build_object('list_id',b,'marker',mb),
   'item_dependencies',jsonb_build_object(a::text,jsonb_build_object(ia::text,jsonb_build_array(ea)),
      b::text,jsonb_build_object(ib::text,jsonb_build_array(eb,edit_b),removed::text,jsonb_build_array(remove_op))));
 op := shoppingapp_sync.operation_key(actor,ma,nonce);
 r := shoppingapp_sync.lock_scoped_intent(ma,op,payload);
 if r.state is distinct from 'pending' or not exists(select from shoppingapp_sync.intent_target
 where owner_id=actor and operation_id=op and marker=mb) then raise exception 'Missing target pin'; end if;
 proof := shoppingapp_sync.pin_scoped_item_chain(ma,op,payload,a,ia);
 if proof->>'name' is distinct from 'A' then raise exception 'Wrong source chain'; end if;
 proof := shoppingapp_sync.pin_scoped_item_chain(ma,op,payload,b,ib);
 if proof->>'name' is distinct from 'B edited' or proof->>'version' is distinct from '2'
 or proof->>'purchased' is distinct from 'true'
 or (select count(*) from shoppingapp_sync.item_effect_dependency where owner_id=actor and operation_id=op)<>3
 then raise exception 'Wrong target chain'; end if;
 if shoppingapp_sync.pin_scoped_item_chain(ma,op,payload,b,ib) is distinct from proof
 then raise exception 'Target replay changed proof'; end if;
 prepared := shoppingapp_sync.prepare_scoped_intent(ma,op,payload);
 if jsonb_array_length(prepared->'source'->'items')<>2
 or not exists(select from jsonb_array_elements(prepared->'source'->'items') where value->>'id'=unchanged::text and value->>'deleted'='false')
 or jsonb_array_length(prepared->'target'->'items')<>1
 or prepared->'target'->'items'->0->>'id' is distinct from ib::text
 or prepared->'target'->'removed_items'->0->>'id' is distinct from removed::text
 or prepared->'target'->'removed_items'->0->>'deleted' is distinct from 'true'
 or (prepared->'target'->>'base_revision')::bigint is distinct from 1::bigint
 or (select count(*) from shoppingapp_sync.item_effect_dependency where owner_id=actor and operation_id=op)<>4
 then raise exception 'Wrong full proven projection'; end if;
 if shoppingapp_sync.prepare_scoped_intent(ma,op,payload) is distinct from prepared
 then raise exception 'Full projection changed on replay'; end if;
 -- A rejected target proof must roll back a new claim and all earlier
 -- successful pins in the same prepare call.
 candidate_nonce := gen_random_uuid();
 candidate_op := shoppingapp_sync.operation_key(actor,ma,candidate_nonce);
 bad := jsonb_set(payload,array['item_dependencies',b::text,ib::text],jsonb_build_array(eb,gen_random_uuid()))
      ||jsonb_build_object('nonce',candidate_nonce);
 begin
   perform shoppingapp_sync.prepare_scoped_intent(ma,candidate_op,bad);
   raise exception 'Invalid full preparation accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm<>'Item dependency not proven; reconciliation required' then raise; end if;
 end;
 if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=candidate_op)
 or exists(select from shoppingapp_sync.intent_target where owner_id=actor and operation_id=candidate_op)
 or exists(select from shoppingapp_sync.item_effect_dependency where owner_id=actor and operation_id=candidate_op)
 then raise exception 'Failed preparation left partial evidence'; end if;
 -- A valid, differently scoped payload cannot reuse an existing operation.
 begin
   perform shoppingapp_sync.lock_scoped_intent(ma,op,
     jsonb_set(payload,'{target}',jsonb_build_object('list_id',c,'marker',mc)) #- array['item_dependencies',b::text]);
   raise exception 'Changed merge scope accepted' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Immutable operation mismatch' then raise; end if;
 end;
 begin
   perform shoppingapp_sync.lock_scoped_intent(ma,op,
      (payload - 'target')||jsonb_build_object('mode','delete_list','item_dependencies','{}'::jsonb));
   raise exception 'Changed mode accepted' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Immutable operation mismatch' then raise; end if;
 end;
 -- Fresh malformed/cross-owner scope must leave no intent or pin.
 for bad in select value from jsonb_array_elements(jsonb_build_array(
   jsonb_set(payload,'{target,marker}',to_jsonb(mc)),
   jsonb_set(payload,'{target}',jsonb_build_object('list_id',f,'marker',mf)) #- array['item_dependencies',b::text],
   jsonb_set(payload,'{source,list_id}',to_jsonb(c)) #- array['item_dependencies',a::text],
   jsonb_set(payload,'{target}',payload->'source') #- array['item_dependencies',b::text],
   payload - 'target',payload||jsonb_build_object('unexpected',true),
   jsonb_set(payload,array['item_dependencies',b::text,ib::text],jsonb_build_array(eb,eb)),
   jsonb_set(payload,'{item_dependencies}',jsonb_build_object(c::text,'{}'::jsonb))
 )) loop
   candidate_nonce := gen_random_uuid();
   candidate_op := shoppingapp_sync.operation_key(actor,ma,candidate_nonce);
   bad := bad||jsonb_build_object('nonce',candidate_nonce);
   begin
     perform shoppingapp_sync.lock_scoped_intent(ma,candidate_op,bad);
     raise exception 'Invalid scope accepted' using errcode='XX000';
   exception when insufficient_privilege or invalid_parameter_value then null;
   end;
   if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=candidate_op)
   then raise exception 'Rejected scope left an intent'; end if;
 end loop;
 -- Target effect cannot be used as evidence in the source.
 candidate_nonce := gen_random_uuid();
 candidate_op := shoppingapp_sync.operation_key(actor,ma,candidate_nonce);
 bad := payload||jsonb_build_object('nonce',candidate_nonce,'item_dependencies',
     jsonb_build_object(a::text,jsonb_build_object(ib::text,jsonb_build_array(eb))));
 begin
   perform shoppingapp_sync.pin_scoped_item_chain(ma,candidate_op,bad,a,ib);
   raise exception 'Cross-list proof accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm<>'Item dependency not proven; reconciliation required' then raise; end if;
 end;
 -- Age just the target: a pending merge retains both originals, but must
 -- not execute against an expired target even while source remains fresh.
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days'
 where owner_id=actor and marker=mb;
 perform shoppingapp_sync.collect();
 if not exists(select from shoppingapp_sync.origin where owner_id=actor and marker=mb)
 then raise exception 'GC removed live target'; end if;
 begin
   perform shoppingapp_sync.lock_scoped_intent(ma,op,payload);
   raise exception 'Expired target accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm<>'Origin expired; reconciliation required' then raise; end if;
 end;
 -- Simulate a terminal decision from the future explicit reconciliation
 -- writer. No domain mutation is claimed by this fixture.
 update shoppingapp_sync.intent set state='done',terminal_at=now()
 where owner_id=actor and operation_id=op;
 r := shoppingapp_sync.lock_scoped_intent(ma,op,payload);
 if r.state is distinct from 'done' then raise exception 'Terminal replay failed'; end if;
 prepared := shoppingapp_sync.prepare_scoped_intent(ma,op,payload);
 if prepared->>'state' is distinct from 'done' or prepared ? 'source' or prepared ? 'target'
 then raise exception 'Terminal replay recalculated a proof'; end if;
 perform shoppingapp_sync.collect();
 if not exists(select from shoppingapp_sync.origin where owner_id=actor and marker=mb)
 then raise exception 'GC removed target of retained receipt'; end if;
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days' where owner_id=actor and marker=ma;
 update shoppingapp_sync.intent set terminal_at=now()-interval '100 days' where owner_id=actor and operation_id=op;
 perform shoppingapp_sync.collect();
 if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=op)
 or exists(select from shoppingapp_sync.origin where owner_id=actor and marker in(ma,mb))
 or exists(select from shoppingapp_sync.intent_target where owner_id=actor and operation_id=op)
 then raise exception 'Expired terminal scope not collected'; end if;
 -- New marker cannot revive old key.
 begin
   perform shoppingapp_sync.lock_scoped_intent(mc,op,
     jsonb_build_object('nonce',nonce,'mode','delete_list','source',
       jsonb_build_object('list_id',c,'marker',mc),'item_dependencies','{}'::jsonb));
   raise exception 'Old operation rebound' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Invalid origin binding' then raise; end if;
 end;
 -- Cancel-first uses the same scoped payload. Terminal target remains pinned.
 ma := (shoppingapp_sync.capture_list(a)).marker;
 mb := (shoppingapp_sync.capture_list(b)).marker;
 nonce := gen_random_uuid();
 op := shoppingapp_sync.operation_key(actor,ma,nonce);
 payload := jsonb_build_object('nonce',nonce,'mode','merge',
  'source',jsonb_build_object('list_id',a,'marker',ma),'target',jsonb_build_object('list_id',b,'marker',mb),
  'item_dependencies','{}'::jsonb);
 r := shoppingapp_sync.cancel_scoped_intent(ma,op,payload);
 if r.state is distinct from 'cancelled' or r.effects<>0
 or (shoppingapp_sync.lock_scoped_intent(ma,op,payload)).state is distinct from 'cancelled'
 then raise exception 'Scoped cancel fence failed'; end if;
end;
$$;
insert into shoppingapp_deletion.tombstones(account_id) values ('48000000-0000-4000-8000-000000000081');
select shoppingapp_deletion.finish_one();
set constraints all immediate;
do $$
begin
 if exists(select from auth.users where id='48000000-0000-4000-8000-000000000081')
 or exists(select from shoppingapp_sync.intent_target where owner_id='48000000-0000-4000-8000-000000000081')
 or exists(select from shoppingapp_sync.origin where owner_id='48000000-0000-4000-8000-000000000081')
 or not exists(select from auth.users where id='48000000-0000-4000-8000-000000000082')
 then raise exception 'Scoped account cleanup failed'; end if;
end;
$$;
rollback;
