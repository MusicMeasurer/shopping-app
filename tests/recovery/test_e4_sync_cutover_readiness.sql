-- 4.1 final compatibility/ACL rehearsal; no hosted changes.
begin;
do $$
begin
 -- Catalog completeness is not release readiness. The real protocol
 -- remains legacy and grants remain closed until the separately approved cutover.
 perform shoppingapp_sync.assert_cutover_ready();
 if (select phase from shoppingapp_sync.protocol where singleton)<>'legacy'
 then raise exception 'Protocol activated before cutover'; end if;
 begin
   drop function public.cancel_e4_list_intent_v2(uuid,uuid,jsonb);
   perform shoppingapp_sync.assert_cutover_ready();
   raise exception 'Incomplete v2 catalog accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then
   if sqlerrm not like 'Required v2 endpoint missing:%' then raise; end if;
 end;
 begin
   grant execute on function public.cancel_e4_list_intent_v2(uuid,uuid,jsonb) to authenticated;
   perform shoppingapp_sync.assert_cutover_ready();
   raise exception 'Exposed v2 catalog accepted' using errcode='XX000';
 exception when insufficient_privilege then
   if sqlerrm not like 'Unreviewed v2 endpoint:%' then raise; end if;
 end;
 perform shoppingapp_sync.assert_cutover_ready();
 if exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname='public' and p.prokind='f'
   and (has_function_privilege('authenticated',p.oid,'execute') or has_function_privilege('service_role',p.oid,'execute'))
   and p.prosrc ~* 'complete_e4_list|merge_e4_personal_lists'
   and p.proname not in ('complete_e4_list','merge_e4_personal_lists'))
 then raise exception 'Unexpected legacy destructive caller'; end if;
end;
$$;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000121'),('48000000-0000-4000-8000-000000000122');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000123','48000000-0000-4000-8000-000000000121','Personal'),
 ('48000000-0000-4000-8000-000000000124','48000000-0000-4000-8000-000000000121','Shared');
insert into public.list_members(list_id,user_id) values ('48000000-0000-4000-8000-000000000124','48000000-0000-4000-8000-000000000122');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000121',true);
do $$
declare
 actor uuid:=auth.uid();
 l uuid:='48000000-0000-4000-8000-000000000123';
 shared uuid:='48000000-0000-4000-8000-000000000124';
 i uuid:=gen_random_uuid();
 ma uuid;
 n uuid:=gen_random_uuid();
 n2 uuid:=gen_random_uuid();
 op uuid;
 op2 uuid;
 body jsonb;
 result shoppingapp_sync.list_result;
begin
 begin
   perform public.capture_e4_list_origin_v2(shared);
   raise exception 'Personal origin includes shared list' using errcode='XX000';
 exception when insufficient_privilege then null;
 end;
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Delete fixture',false,null);
 reset role;
 ma:=(shoppingapp_sync.capture_list(l)).marker;
 op:=shoppingapp_sync.operation_key(actor,ma,n);
 op2:=shoppingapp_sync.operation_key(actor,ma,n2);
 body:=jsonb_build_object('nonce',n,'mode','delete_list','source',jsonb_build_object('list_id',l,'marker',ma),'item_dependencies','{}'::jsonb,
 'expected',jsonb_build_object('source',jsonb_build_object('name','Personal','kind','permanent','items',
 jsonb_build_object(i::text,jsonb_build_object('version',1,'name','Delete fixture','purchased',false,'quantity',null,'unit',null)))));
 perform shoppingapp_sync.prepare_list_intent(ma,op,body);
 -- Direct fixture mutation simulates the future writer while the witness
 -- captures the preceding active state under the same transaction lock.
 update public.shopping_items set deleted_at=now(),version=2 where id=i;
 update public.shopping_lists set deleted_at=now(),revision=revision+1 where id=l;
 perform shoppingapp_sync.record_object_result(ma,op,n,l,i,'deleted',null,null,null);
 perform shoppingapp_sync.record_list_result(ma,op,n,l,'deleted',null);
 if (shoppingapp_sync.finish_list_intent(ma,op,n)).state<>'done' then raise exception 'Parent not finalized'; end if;
 -- A later writer observes a tombstone before attempting to execute. It
 -- cannot manufacture a new applied removal receipt. Explicit reuse works.
 perform shoppingapp_sync.prepare_list_intent(ma,op2,body||jsonb_build_object('nonce',n2));
 begin
   perform shoppingapp_sync.record_object_result(ma,op2,n2,l,i,'deleted',null,null,null);
   raise exception 'Old tombstone accepted as new effect' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 begin
   perform shoppingapp_sync.record_list_result(ma,op2,n2,l,'deleted',null);
   raise exception 'Old list tombstone accepted as new effect' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 perform shoppingapp_sync.reuse_object_result(ma,op2,n2,l,i,op,false);
 result:=shoppingapp_sync.reuse_list_result(ma,op2,n2,l,op,'deleted',null);
 if result.provenance<>'equivalent' or not exists(select from shoppingapp_sync.list_evidence_dependency
 where owner_id=actor and operation_id=op2 and evidence_operation_id=op and list_id=l)
 then raise exception 'Equivalent list proof not pinned'; end if;
 if (shoppingapp_sync.finish_list_intent(ma,op2,n2)).state<>'done' then raise exception 'Equivalent parent not finalized'; end if;
end;
$$;
set constraints all immediate;
rollback;

-- Expiry cannot renew a destructive intention; a known zero-effect
-- operation can still be explicitly cancelled under its original lock.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000131');
insert into public.shopping_lists(id,owner_id,name) values
 ('48000000-0000-4000-8000-000000000132','48000000-0000-4000-8000-000000000131','Cancel expired');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000131',true);
do $$
declare
 actor uuid:=auth.uid();
 l uuid:='48000000-0000-4000-8000-000000000132';
 ma uuid;
 n uuid:=gen_random_uuid();
 op uuid;
 body jsonb;
begin
 ma:=(shoppingapp_sync.capture_list(l)).marker;
 op:=shoppingapp_sync.operation_key(actor,ma,n);
 body:=jsonb_build_object('nonce',n,'mode','delete_list','source',jsonb_build_object('list_id',l,'marker',ma),'item_dependencies','{}'::jsonb,
 'expected',jsonb_build_object('source',jsonb_build_object('name','Cancel expired','kind','permanent','items','{}'::jsonb)));
 perform shoppingapp_sync.prepare_list_intent(ma,op,body);
 perform shoppingapp_sync.release_execution(shoppingapp_sync.lock_existing_intent(ma,op,n));
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days' where owner_id=actor and marker=ma;
 if public.cancel_e4_list_intent_v2(ma,op,body)->>'state' is distinct from 'cancelled'
 then raise exception 'Known expired cancellation failed'; end if;
 if (shoppingapp_sync.prepare_list_intent(ma,op,body))->>'state' is distinct from 'cancelled'
 then raise exception 'Late expired apply escaped cancellation'; end if;
 if (select issued_at from shoppingapp_sync.origin where owner_id=actor and marker=ma)>now()-interval '99 days'
 then raise exception 'Cancellation renewed origin'; end if;
end;
$$;
set constraints all immediate;
rollback;
