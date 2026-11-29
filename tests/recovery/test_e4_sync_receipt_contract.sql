-- 4.1 contract rehearsal. Test-only domain mutations stand in for the
-- future atomic 4.2 writer. No production API is activated.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000101'),('48000000-0000-4000-8000-000000000102');
insert into public.shopping_lists(id,owner_id,name,kind) values
 ('48000000-0000-4000-8000-000000000103','48000000-0000-4000-8000-000000000101','Receipt source','permanent'),
 ('48000000-0000-4000-8000-000000000104','48000000-0000-4000-8000-000000000102','Foreign','permanent');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000101',true);
do $$
<<fixture>>
declare
 actor uuid:=auth.uid();
 l uuid:='48000000-0000-4000-8000-000000000103';
 i uuid:=gen_random_uuid();
 j uuid:=gen_random_uuid();
 marker uuid;
 n uuid:=gen_random_uuid();
 n2 uuid:=gen_random_uuid();
 op uuid;
 op2 uuid;
 archive uuid:=gen_random_uuid();
 old_archive uuid:=gen_random_uuid();
 payload jsonb;
 payload2 jsonb;
 expected jsonb;
 r shoppingapp_sync.object_result;
 lr shoppingapp_sync.list_result;
 conflict_row shoppingapp_sync.conflict;
 newer shoppingapp_sync.conflict;
 decision_nonce uuid:=gen_random_uuid();
 d shoppingapp_sync.decision;
 receipt jsonb;
begin
 if has_function_privilege('authenticated','public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)','execute')
 or has_function_privilege('anon','public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)','execute')
 or has_function_privilege('service_role','shoppingapp_sync.begin_decision(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_table_privilege('authenticated','shoppingapp_sync.object_result','insert')
 then raise exception 'Receipt contract exposed before cutover'; end if;
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null);
 perform public.apply_item_change(gen_random_uuid(),l,'add',j,'Bread',false,null);
 reset role;
 marker:=(shoppingapp_sync.capture_list(l)).marker;
 op:=shoppingapp_sync.operation_key(actor,marker,n);
 op2:=shoppingapp_sync.operation_key(actor,marker,n2);
 expected:=jsonb_build_object('source',jsonb_build_object('name','Receipt source','kind','permanent','items',
 jsonb_build_object(i::text,jsonb_build_object('version',1,'name','Milk','purchased',true,'quantity',null,'unit',null),
 j::text,jsonb_build_object('version',1,'name','Bread','purchased',false,'quantity',null,'unit',null))));
 payload:=jsonb_build_object('nonce',n,'mode','all_purchased','source',jsonb_build_object('list_id',l,'marker',marker),
 'expected',expected,'item_dependencies','{}'::jsonb);
 payload2:=payload||jsonb_build_object('nonce',n2);
 perform shoppingapp_sync.prepare_list_intent(marker,op,payload);
 perform shoppingapp_sync.prepare_list_intent(marker,op2,payload2);
 begin
   perform shoppingapp_sync.record_object_result(marker,op,n,l,i,'deleted',null,null,null);
   raise exception 'Unexecuted result accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 -- Real test rows, deliberately written by fixture owner in this transaction.
 update public.shopping_items set deleted_at=now(),version=2 where id=i;
 update public.shopping_lists set revision=revision+1 where id=l;
 insert into public.e4_archive_completions(id,owner_id,source_list_id,source_list_name,operation_id)
 values(old_archive,actor,l,'Receipt source',gen_random_uuid()),(archive,actor,l,'Receipt source',op);
 insert into public.e4_archive_items(completion_id,ordinal,source_item_id,name) values(old_archive,0,i,'Milk'),(archive,0,i,'Milk');
 begin
   perform shoppingapp_sync.record_object_result(marker,op,n,l,i,'archived',old_archive,0,null);
   raise exception 'Historical archive accepted as new effect' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm<>'Archive provenance unavailable' then raise; end if;
 end;
 r:=shoppingapp_sync.record_object_result(marker,op,n,l,i,'archived',archive,0,null);
 if r.archive_id is distinct from archive or r.final_version<>2 or r.base_version<>1
 or (shoppingapp_sync.record_object_result(marker,op,n,l,i,'archived',archive,0,null)).archive_id is distinct from archive
 or (select effects from shoppingapp_sync.intent where owner_id=actor and operation_id=op)<>1
 then raise exception 'Confirmed object replay failed'; end if;
 begin
   update shoppingapp_sync.object_result set final_version=3 where owner_id=actor and operation_id=op and item_id=i;
   raise exception 'Receipt rewrite accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 r:=shoppingapp_sync.reuse_object_result(marker,op2,n2,l,i,op,false);
 if r.archive_id is distinct from archive or r.provenance<>'equivalent'
 or not exists(select from shoppingapp_sync.evidence_dependency where owner_id=actor and operation_id=op2 and evidence_operation_id=op and item_id=i)
 then raise exception 'Equivalent evidence not pinned'; end if;
 lr:=shoppingapp_sync.record_list_result(marker,op,n,l,'preserved',null);
 if lr.outcome<>'preserved' then raise exception 'List receipt missing'; end if;
 conflict_row:=shoppingapp_sync.publish_conflict(marker,op,n,l,'item',j,'["preserve","delete"]');
 if conflict_row.revision<>1 or (shoppingapp_sync.publish_conflict(marker,op,n,l,'item',j,'["preserve","delete"]')).revision<>1
 then raise exception 'Stable conflict failed'; end if;
 -- Simulate competing ordinary edit after display, before decision.
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),l,'update',j,'Bread changed',false,1);
 reset role;
 begin
   perform shoppingapp_sync.begin_decision(marker,op,n,conflict_row.conflict_id,1,decision_nonce,'delete');
   raise exception 'Stale observation accepted' using errcode='XX000';
 exception when serialization_failure then null;
 end;
 newer:=shoppingapp_sync.publish_conflict(marker,op,n,l,'item',j,'["preserve","delete"]');
 if newer.conflict_id<>conflict_row.conflict_id or newer.revision<>2 then raise exception 'Conflict revision failed'; end if;
 begin
   perform shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,1,decision_nonce,'delete');
   raise exception 'Old conflict revision accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 -- Known old intent can be explicitly reconciled without a renewed origin.
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days' where owner_id=actor and shoppingapp_sync.origin.marker=fixture.marker; 
 d:=shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'preserve');
 if d.result is not null or (shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'preserve')).decision_id<>d.decision_id
 then raise exception 'Decision reservation reported false success'; end if;
 begin
   perform shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'delete');
   raise exception 'Changed decision accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 begin
   perform shoppingapp_sync.finish_list_intent(marker,op,n);
   raise exception 'Unresolved parent finalized' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 -- A new independent item must not invalidate the item decision.
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),l,'add',gen_random_uuid(),'Independent',false,null);
 reset role;
 if (shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'preserve')).decision_id<>d.decision_id
 then raise exception 'Independent item invalidated decision'; end if;
 receipt:=public.inspect_e4_list_receipt_v2(marker,op,n);
 if receipt->>'state' is distinct from 'partial' or jsonb_array_length(receipt->'objects')<>1
 or jsonb_array_length(receipt->'lists')<>1 or jsonb_array_length(receipt->'conflicts')<>1
 or jsonb_array_length(receipt->'decisions')<>1 then raise exception 'Incomplete receipt'; end if;
 perform set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000102',true);
 receipt:=public.inspect_e4_list_receipt_v2(marker,shoppingapp_sync.operation_key(auth.uid(),marker,n),n);
 if receipt->>'state'<>'unknown' or receipt ? 'objects' then raise exception 'Foreign receipt disclosed'; end if;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 -- An immutable choice also binds any explicit custom parameters.
 begin
   perform shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'preserve','{"changed":true}');
   raise exception 'Changed decision details accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 -- Explicit preserve is confirmed through a receipt before closing the
 -- conflict; terminal parent replay cannot acquire additional effects.
 perform shoppingapp_sync.record_object_result(marker,op,n,l,j,'preserved',null,null,null);
 d:=shoppingapp_sync.finish_decision(marker,op,n,d.decision_id);
 if d.result->>'choice' is distinct from 'preserve' then raise exception 'Decision receipt missing'; end if;
 if (shoppingapp_sync.begin_decision(marker,op,n,newer.conflict_id,2,decision_nonce,'preserve')).result is distinct from d.result
 then raise exception 'Decision receipt replay failed'; end if;
 if (shoppingapp_sync.finish_list_intent(marker,op,n)).state is distinct from 'done'
 then raise exception 'Complete parent not finalized'; end if;
 -- A prepared operation cannot leave its ephemeral pre-write witness at commit.
 begin
   set constraints shoppingapp_sync.sync_execution_release immediate;
   raise exception 'Unreleased witness accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 perform shoppingapp_sync.release_execution(shoppingapp_sync.lock_existing_intent(marker,op2,n2));
end;
$$;
rollback;

-- Recovery reservation does not create a list. A successful decision
-- returns the same newly allocated independent ID even after conflict removal.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000111');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000112','48000000-0000-4000-8000-000000000111','Restore source');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000111',true);
do $$
declare
 actor uuid:=auth.uid();
 old_list uuid:='48000000-0000-4000-8000-000000000112';
 origin_id uuid;
 n uuid:=gen_random_uuid();
 op uuid;
 decision_nonce uuid:=gen_random_uuid();
 body jsonb;
 c shoppingapp_sync.conflict;
 d shoppingapp_sync.decision;
 new_id uuid;
begin
 origin_id:=(shoppingapp_sync.capture_list(old_list)).marker;
 op:=shoppingapp_sync.operation_key(actor,origin_id,n);
 body:=jsonb_build_object('nonce',n,'mode','delete_list','source',jsonb_build_object('list_id',old_list,'marker',origin_id),
   'expected',jsonb_build_object('source',jsonb_build_object('name','Restore source','kind','permanent','items','{}'::jsonb)),
   'item_dependencies','{}'::jsonb);
 perform shoppingapp_sync.prepare_list_intent(origin_id,op,body);
 -- Fixture for a separately confirmed deletion. The recovery writer is
 -- not implemented in 4.1.
 update public.shopping_lists set deleted_at=now(),revision=revision+1 where id=old_list;
 c:=shoppingapp_sync.publish_conflict(origin_id,op,n,old_list,'list',old_list,'["restore_list"]');
 d:=shoppingapp_sync.begin_decision(origin_id,op,n,c.conflict_id,c.revision,decision_nonce,'restore_list');
 new_id:=d.new_list_id;
 if new_id is null or new_id=old_list or d.result is not null or exists(select from public.shopping_lists where id=new_id)
 then raise exception 'Reservation treated as restore'; end if;
 begin
   perform shoppingapp_sync.finish_decision(origin_id,op,n,d.decision_id);
   raise exception 'Nonexistent recovery confirmed' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 insert into public.shopping_lists(id,owner_id,name) values(new_id,actor,'Independent restored');
 d:=shoppingapp_sync.finish_decision(origin_id,op,n,d.decision_id);
 if d.result->>'new_list_id' is distinct from new_id::text
 or (shoppingapp_sync.begin_decision(origin_id,op,n,c.conflict_id,c.revision,decision_nonce,'restore_list')).new_list_id is distinct from new_id
 or (select effects from shoppingapp_sync.intent where owner_id=actor and operation_id=op)<>1
 then raise exception 'Recovery receipt replay failed'; end if;
 perform shoppingapp_sync.release_execution(shoppingapp_sync.lock_existing_intent(origin_id,op,n));
end;
$$;
rollback;
