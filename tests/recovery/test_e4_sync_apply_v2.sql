-- 4.2 real writer acceptance on disposable PostgreSQL; no persistent lab.
begin;
insert into auth.users(id) values ('49000000-0000-4000-8000-000000000001'),('49000000-0000-4000-8000-000000000002');
select set_config('request.jwt.claim.sub','49000000-0000-4000-8000-000000000001',true);
update shoppingapp_sync.protocol set phase='v2' where singleton;
-- Candidate API access in this rolled-back fixture only.
do $$
begin
 if has_function_privilege('authenticated','public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
 or has_function_privilege('anon','public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_function_privilege('service_role','public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','execute') then raise exception 'Writer exposed before cutover'; end if;
end;
$$;
grant execute on function public.apply_e4_list_intent_v2(uuid,uuid,jsonb),
 public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb) to authenticated;
-- A test helper only, never installed outside the rolled back transaction.
create function shoppingapp_sync.test_payload(p_source uuid,p_marker uuid,p_mode text,p_nonce uuid)
returns jsonb language sql set search_path='' as $$
 select jsonb_build_object('nonce',p_nonce,'mode',p_mode,'source',jsonb_build_object('list_id',p_source,'marker',p_marker),
 'item_dependencies','{}'::jsonb,'expected',jsonb_build_object('source',jsonb_build_object(
 'name',o.snapshot->'name','kind',o.snapshot->'kind','items',coalesce((select jsonb_object_agg(value->>'id',value-array['id','created_at']) from jsonb_array_elements(o.snapshot->'items')),'{}'))))
 from shoppingapp_sync.origin o where o.owner_id=auth.uid() and o.marker=p_marker
$$;
do $$
declare
 actor uuid:=auth.uid();
 l uuid;
 i uuid;
 j uuid;
 fresh uuid;
 marker uuid;
 n uuid;
 n2 uuid;
 op uuid;
 op2 uuid;
 body jsonb;
 body2 jsonb;
 r jsonb;
 replay jsonb;
 c jsonb;
 d uuid;
 mode_now text;
 kind_now text;
 desired_archives integer;
 expected_active integer;
 archive_count integer;
 old_value numeric;
begin
 -- Five modes, both list kinds, independent add after capture on permanent
 -- lists, and repeat delivery of exact operation.
 foreach kind_now in array array['permanent','oneoff'] loop
  foreach mode_now in array array['marked_only','all_purchased','none_purchased','archive_purchased','delete_list'] loop
   l:=gen_random_uuid(); i:=gen_random_uuid(); j:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Mode '||l::text,kind_now);
   perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null,2,'l');
   perform public.apply_item_change(gen_random_uuid(),l,'add',j,'Bread',false,null);
   marker:=(shoppingapp_sync.capture_list(l)).marker;
   n:=gen_random_uuid(); op:=shoppingapp_sync.operation_key(actor,marker,n);
   body:=shoppingapp_sync.test_payload(l,marker,mode_now,n);
   if kind_now='permanent' and mode_now<>'delete_list' then
     fresh:=gen_random_uuid(); perform public.apply_item_change(gen_random_uuid(),l,'add',fresh,'Independent',false,null);
   else fresh:=null; end if;
   set local role authenticated;
   r:=public.apply_e4_list_intent_v2(marker,op,body);
   replay:=public.apply_e4_list_intent_v2(marker,op,body);
   reset role;
   if r->>'state'<>'done' or replay is distinct from r then raise exception 'Mode/replay failed % %: %',kind_now,mode_now,r; end if;
   desired_archives:=case when mode_now='all_purchased' then 2 when mode_now in ('marked_only','archive_purchased') then 1 else 0 end;
   select count(*) into archive_count from public.e4_archive_completions a join public.e4_archive_items x on x.completion_id=a.id where a.owner_id=actor and a.operation_id=op;
   expected_active:=case when mode_now='archive_purchased' then 1 else 0 end + case when fresh is null then 0 else 1 end;
   if archive_count<>desired_archives or (select count(*) from public.shopping_items where list_id=l and deleted_at is null)<>expected_active
   or (select deleted_at is not null from public.shopping_lists where id=l) is distinct from (mode_now='delete_list' or (kind_now='oneoff' and mode_now<>'archive_purchased'))
   then raise exception 'Mode domain result incorrect % %',kind_now,mode_now; end if;
  end loop;
 end loop;
 -- Scenario 1/2: changed item and new purchase; agree independent item,
 -- reject stale choice, explicitly preserve new item, then keep oneoff list.
 l:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();fresh:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Concurrent oneoff','oneoff');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Changed',true,null);
 perform public.apply_item_change(gen_random_uuid(),l,'add',j,'Agreed',true,null);
 marker:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,marker,n);
 body:=shoppingapp_sync.test_payload(l,marker,'all_purchased',n);
 perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Changed',true,1,3,'l');
 perform public.apply_item_change(gen_random_uuid(),l,'add',fresh,'New',false,null);
 r:=public.apply_e4_list_intent_v2(marker,op,body);
 if r->>'state'<>'partial' or jsonb_array_length(r->'objects')<>1 or not exists(select from public.shopping_items where id=i and deleted_at is null)
 or not exists(select from public.shopping_items where id=fresh and deleted_at is null) then raise exception 'Partial independent result failed'; end if;
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=i::text;
 perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Changed',true,2,4,'l');
 begin
   perform public.resolve_e4_list_conflict_v2(marker,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'archive','{}');
   raise exception 'Stale choice accepted' using errcode='XX000';
 exception when serialization_failure then null;
 end;
 r:=public.apply_e4_list_intent_v2(marker,op,body);
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=i::text;
 if (c->>'revision')::int<>2 then raise exception 'Conflict did not refresh'; end if;
 d:=gen_random_uuid();
 r:=public.resolve_e4_list_conflict_v2(marker,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,d,'archive','{}');
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=fresh::text;
 if c is null then raise exception 'New purchase not surfaced'; end if;
 r:=public.resolve_e4_list_conflict_v2(marker,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'preserve','{}');
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_kind'='list';
 if c->'choices' is distinct from '["preserve"]'::jsonb then raise exception 'Unsafe list choice with remaining items'; end if;
 r:=public.resolve_e4_list_conflict_v2(marker,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'preserve','{}');
 if r->>'state'<>'done' or not exists(select from public.shopping_items where id=fresh and deleted_at is null)
 or (select x.quantity from public.e4_archive_items x join public.e4_archive_completions a on a.id=x.completion_id where a.operation_id=op and x.source_item_id=i)<>4
 then raise exception 'Resolved domain result failed'; end if;
 -- Archive first wins later delete, and repeat does not change archive.
 l:=gen_random_uuid(); i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Archive priority');
 perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Original',true,null,2,'l');
 marker:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();n2:=gen_random_uuid();
 op:=shoppingapp_sync.operation_key(actor,marker,n);op2:=shoppingapp_sync.operation_key(actor,marker,n2);
 body:=shoppingapp_sync.test_payload(l,marker,'all_purchased',n);body2:=shoppingapp_sync.test_payload(l,marker,'none_purchased',n2);
 perform public.apply_e4_list_intent_v2(marker,op,body);
 r:=public.apply_e4_list_intent_v2(marker,op2,body2);
 if r->>'state'<>'done' or r->'objects'->0->>'provenance'<>'archive_priority'
 or (select count(*) from public.e4_archive_items where source_item_id=i)<>1
 or not exists(select from shoppingapp_internal.account_feed_events where account_id=actor and entity_id=i and semantics->>'operation_id'=op2::text and semantics->>'event_reason'='archived')
 then raise exception 'Archive priority failed'; end if;
 -- Ordinary delete first, same deletion equivalence vs archive conflict;
 -- explicitly recover a new purchase without changing the prior tombstone.
 l:=gen_random_uuid(); i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Delete first');
 perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Oil',true,null,2,'l');
 marker:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();n2:=gen_random_uuid();
 op:=shoppingapp_sync.operation_key(actor,marker,n);op2:=shoppingapp_sync.operation_key(actor,marker,n2);
 body:=shoppingapp_sync.test_payload(l,marker,'none_purchased',n);body2:=shoppingapp_sync.test_payload(l,marker,'all_purchased',n2);
 perform public.apply_item_change(gen_random_uuid(),l,'delete',i,null,null,1);
 r:=public.apply_e4_list_intent_v2(marker,op,body);
 if r->>'state'<>'done' or r->'objects'->0->>'provenance'<>'equivalent' then raise exception 'Ordinary delete not recognized'; end if;
 r:=public.apply_e4_list_intent_v2(marker,op2,body2);
 if r->>'state'<>'conflict' then raise exception 'Delete/archive conflict missing'; end if;
 c:=r->'conflicts'->0;d:=gen_random_uuid();
 r:=public.resolve_e4_list_conflict_v2(marker,op2,n2,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,d,'restore_purchase','{}');
 replay:=public.resolve_e4_list_conflict_v2(marker,op2,n2,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,d,'restore_purchase','{}');
 if r->>'state'<>'done' or r is distinct from replay or (select count(*) from public.shopping_items where list_id=l and deleted_at is null and id<>i and quantity=2)<>1
 or exists(select from public.e4_archive_items where source_item_id=i)
 then raise exception 'Explicit independent purchase recovery failed'; end if;
end;
$$;
set constraints all immediate;
rollback;
