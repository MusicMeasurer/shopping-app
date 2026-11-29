-- Real writer and cancellation acceptance on disposable PostgreSQL; no persistent lab.
begin;
insert into auth.users(id) values ('49000000-0000-4000-8000-000000000001'),('49000000-0000-4000-8000-000000000002');
select set_config('request.jwt.claim.sub','49000000-0000-4000-8000-000000000001',true);
update shoppingapp_sync.protocol set phase='v2' where singleton;
-- Candidate API access in this rolled-back fixture only.
do $$
begin
 if has_function_privilege('authenticated','public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
 or has_function_privilege('anon','public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_function_privilege('service_role','public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
 or has_function_privilege('anon','public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
 or has_function_privilege('authenticated','public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
 or has_function_privilege('service_role','public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)','execute') then raise exception 'Writer exposed before cutover'; end if;
end;
$$;
grant execute on function public.apply_e4_list_intent_v2(uuid,uuid,jsonb),
 public.cancel_e4_list_intent_v2(uuid,uuid,jsonb),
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
 if r->>'state'<>'partial' or jsonb_array_length(r->'objects')<>1 or jsonb_array_length(r->'conflicts')<>2 or not exists(select from public.shopping_items where id=i and deleted_at is null)
 or not exists(select from public.shopping_items where id=fresh and deleted_at is null) then raise exception 'Partial independent result failed'; end if;
 set local role authenticated;
 replay:=public.cancel_e4_list_intent_v2(marker,op,body);
 reset role;
 if replay is distinct from r then raise exception 'Cancel rewrote partial receipt'; end if;
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=i::text;
 perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Changed',true,2,4,'l');
 r:=public.resolve_e4_list_conflict_v2(marker,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'archive','{}');
 select value into c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=i::text;
 if (c->>'revision')::int<>2 or not exists(select from public.shopping_items where id=i and deleted_at is null)
 or jsonb_array_length(r->'objects')<>1 then raise exception 'Stale choice mutated or did not refresh'; end if;
 r:=public.apply_e4_list_intent_v2(marker,op,body);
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

-- Both orders of competing completion/delete, type changes, name choices,
-- merge dependencies, cancellation, and immutable archive.
do $$
declare
 actor uuid:=auth.uid();
 l uuid; t uuid; i uuid; j uuid; k uuid; fresh uuid;
 m uuid; mt uuid; n uuid; n2 uuid; op uuid; op2 uuid;
 body jsonb; body2 jsonb; r jsonb; replay jsonb; c jsonb;
 d uuid; rev bigint; old_kind text; new_kind text;
 first_mode text; second_mode text; first_result jsonb;
 archive_before jsonb; archive_after jsonb; choices jsonb;
 original_target jsonb; moved_id uuid; dependent uuid;
 begin_cancel boolean;
begin
 -- Scenario 3/4: both delivery orders, including equivalent no-archive
 -- outcomes on oneoff and differing archive outcomes.
 for first_mode,second_mode in select * from (values
   ('none_purchased','delete_list'),('delete_list','none_purchased'),
   ('all_purchased','all_purchased'),('all_purchased','delete_list'),
   ('delete_list','all_purchased')) v(a,b) loop
   l:=gen_random_uuid(); i:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Pair '||l::text,'oneoff');
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null);
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();n2:=gen_random_uuid();
   op:=shoppingapp_sync.operation_key(actor,m,n);op2:=shoppingapp_sync.operation_key(actor,m,n2);
   body:=shoppingapp_sync.test_payload(l,m,first_mode,n);body2:=shoppingapp_sync.test_payload(l,m,second_mode,n2);
   first_result:=public.apply_e4_list_intent_v2(m,op,body);
   if first_result->>'state'<>'done' then raise exception 'First completion not done'; end if;
   select coalesce(jsonb_agg(to_jsonb(x) order by x.completion_id,x.ordinal),'[]') into archive_before from public.e4_archive_items x where x.source_item_id=i;
   r:=public.apply_e4_list_intent_v2(m,op2,body2);
   if first_mode='delete_list' and second_mode='all_purchased' then
     if r->>'state'<>'conflict' then raise exception 'Archive after deletion did not conflict'; end if;
     c:=r->'conflicts'->0;
     r:=public.resolve_e4_list_conflict_v2(m,op2,n2,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'accept_current','{}');
     if r->>'state'<>'done' or r->'objects'->0->>'outcome'<>'reconciled' then raise exception 'Explicit deletion acknowledgement failed'; end if;
   else
     if r->>'state'<>'done' then raise exception 'Equivalent/prioritized completion failed: % % %',first_mode,second_mode,r; end if;
   end if;
   select coalesce(jsonb_agg(to_jsonb(x) order by x.completion_id,x.ordinal),'[]') into archive_after from public.e4_archive_items x where x.source_item_id=i;
   if archive_after is distinct from archive_before then raise exception 'Confirmed archive changed'; end if;
 end loop;
 -- Scenario 5: both original kinds and both orders of metadata delivery.
 foreach old_kind in array array['permanent','oneoff'] loop
   new_kind:=case when old_kind='permanent' then 'oneoff' else 'permanent' end;
   l:=gen_random_uuid(); i:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Type before '||l::text,old_kind);
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Tea',true,null);
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
   body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
   select revision into rev from public.shopping_lists where id=l;
   perform public.apply_e4_list_metadata(gen_random_uuid(),l,rev,null,new_kind,null);
   r:=public.apply_e4_list_intent_v2(m,op,body);
   if old_kind='permanent' then
     if r->>'state'<>'done' or not exists(select from public.shopping_lists where id=l and kind='oneoff' and deleted_at is null)
     then raise exception 'Permanent completion wrongly removed converted list'; end if;
   else
     if r->>'state'<>'partial' or jsonb_array_length(r->'objects')<>1 or r->'conflicts'->0->>'subject_kind'<>'list'
     then raise exception 'Oneoff kind change did not isolate list conflict'; end if;
     c:=r->'conflicts'->0;
     r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'preserve','{}');
     if r->>'state'<>'done' or not exists(select from public.shopping_lists where id=l and kind='permanent' and deleted_at is null)
     then raise exception 'Preserved converted oneoff failed'; end if;
   end if;
 end loop;
 -- Original permanent completes first, then metadata still changes type.
 l:=gen_random_uuid(); i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Type after');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Tea',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_e4_list_intent_v2(m,op,body);
 select revision into rev from public.shopping_lists where id=l;
 perform public.apply_e4_list_metadata(gen_random_uuid(),l,rev,null,'oneoff',null);
 if not exists(select from public.shopping_lists where id=l and kind='oneoff' and deleted_at is null)
 then raise exception 'Type after completion failed'; end if;
 -- Scenario 8 and manual merge choice: exact source/target, custom quantity,
 -- rename source duplicate, new destination ID, preserved target type.
 l:=gen_random_uuid();t:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();k:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Merge source','oneoff'),(t,actor,'Merge target','permanent');
 perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null,2,'l');
 perform public.apply_item_change(gen_random_uuid(),l,'add',k,'Bread',false,null);
 perform public.apply_e4_item_change(gen_random_uuid(),t,'add',j,'MILK',false,null,1,'l');
 m:=(shoppingapp_sync.capture_list(l)).marker;mt:=(shoppingapp_sync.capture_list(t)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'merge',n);
 body:=body||jsonb_build_object('target',jsonb_build_object('list_id',t,'marker',mt),
   'expected',(body->'expected')||jsonb_build_object('target',shoppingapp_sync.test_payload(t,mt,'merge',n)->'expected'->'source'),
   'merge_choices',jsonb_build_object(public.e4_item_name_key('Milk'),jsonb_build_object('keep_id',j,
   'custom',jsonb_build_object('quantity',4,'unit','l','purchased',true),'renamed',jsonb_build_object(i::text,'Extra milk'))));
 r:=public.apply_e4_list_intent_v2(m,op,body);
 replay:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'done' or replay is distinct from r or jsonb_array_length(r->'objects')<>3
 or not exists(select from public.shopping_lists where id=l and deleted_at is not null)
 or not exists(select from public.shopping_lists where id=t and deleted_at is null and kind='permanent')
 or (select count(*) from public.shopping_items where list_id=t and deleted_at is null)<>3
 or not exists(select from public.shopping_items where id=j and quantity=4 and purchased)
 or not exists(select from public.shopping_items where list_id=t and id<>i and name='Extra milk' and quantity=2 and deleted_at is null)
 or not exists(select from shoppingapp_internal.account_feed_events where account_id=actor and entity_id=l and semantics->>'event_reason'='merged' and semantics->>'target_list_id'=t::text)
 then raise exception 'Real merge/replay incorrect: %',r; end if;
 -- Merge with a changed target cannot apply the old decision, even if the
 -- source is unchanged. Explicit replan creates no new effects.
 l:=gen_random_uuid();t:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Changed merge source'),(t,actor,'Changed merge target');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'One',false,null);
 perform public.apply_item_change(gen_random_uuid(),t,'add',j,'Two',false,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;mt:=(shoppingapp_sync.capture_list(t)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'merge',n);
 body:=body||jsonb_build_object('target',jsonb_build_object('list_id',t,'marker',mt),
   'expected',(body->'expected')||jsonb_build_object('target',shoppingapp_sync.test_payload(t,mt,'merge',n)->'expected'->'source'),'merge_choices','{}'::jsonb);
 perform public.apply_item_change(gen_random_uuid(),t,'update',j,'Changed two',false,1);
 r:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'conflict' or r->>'effects'<>'0' or jsonb_array_length(r->'objects')<>0
 or not exists(select from public.shopping_items where id=i and deleted_at is null) then raise exception 'Changed merge had effects'; end if;
 c:=r->'conflicts'->0;d:=gen_random_uuid();
 r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,d,'replan_merge','{}');
 replay:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'cancelled' or replay is distinct from r then raise exception 'Old merge revived after replan'; end if;
 -- Scenario 6: actual cancel-first and effect-first, using the same parent
 -- and full immutable payload, via the closed 4.3 cancellation RPC.
 foreach begin_cancel in array array[true,false] loop
   l:=gen_random_uuid();i:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Fence '||l::text);
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null);
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
   body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
   set local role authenticated;
   if begin_cancel then
     replay:=public.cancel_e4_list_intent_v2(m,op,body);
     if replay->>'effects'<>'0' or jsonb_array_length(replay->'objects')<>0
     or jsonb_array_length(replay->'lists')<>0 then raise exception 'Cancelled receipt contains effects'; end if;
   end if;
   r:=public.apply_e4_list_intent_v2(m,op,body);
   replay:=public.cancel_e4_list_intent_v2(m,op,body);
   if replay is distinct from r then raise exception 'Cancel/replay receipt mismatch'; end if;
   begin
     perform public.cancel_e4_list_intent_v2(m,op,jsonb_set(body,'{mode}','"none_purchased"'));
     raise exception 'Changed cancellation payload accepted' using errcode='XX000';
   exception when raise_exception then
     if sqlerrm<>'Immutable operation mismatch' then raise; end if;
   end;
   reset role;
   replay:=public.inspect_e4_list_receipt_v2(m,op,n);
   if replay->>'state' is distinct from (case when begin_cancel then 'cancelled' else 'done' end)
   or (select deleted_at is not null from public.shopping_items where id=i) is distinct from (not begin_cancel)
   or (select count(*) from public.e4_archive_items where source_item_id=i)<>(case when begin_cancel then 0 else 1 end)
   then raise exception 'Real cancellation fence failed'; end if;
 end loop;
 -- Empty explicit deletion and foreign-scope rejection.
 l:=gen_random_uuid();insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Empty deletion');
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'delete_list',n);
 r:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'done' or jsonb_array_length(r->'objects')<>0 or not exists(select from public.shopping_lists where id=l and deleted_at is not null)
 then raise exception 'Empty deletion failed'; end if;
 perform set_config('request.jwt.claim.sub','49000000-0000-4000-8000-000000000002',true);
 begin
   perform public.apply_e4_list_intent_v2(m,op,body);
   raise exception 'Foreign operation applied' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Invalid origin binding' then raise; end if;
 end;
 set local role authenticated;
 begin
   perform public.cancel_e4_list_intent_v2(m,op,body);
   raise exception 'Foreign cancellation accepted' using errcode='XX000';
 exception when invalid_parameter_value then null;
 end;
 reset role;
 perform set_config('request.jwt.claim.sub',actor::text,true);
end;
$$;


-- Late ordinary writers must not modify confirmed archive or resurrect a
-- list. The read-only 4.3 handoff supplies exact retained removal evidence.
do $$
declare
 actor uuid:=auth.uid();
 l uuid; t uuid; independent uuid; i uuid; j uuid; k uuid;
 m uuid; mt uuid; n uuid; n2 uuid; op uuid; op2 uuid;
 body jsonb; body2 jsonb; r jsonb; c jsonb;
 old_archive jsonb; restored uuid; restore_op uuid;
 cancel_op uuid; original_delete uuid; cancel_payload jsonb;
 cancel_first boolean; other_list uuid;
begin
 if has_function_privilege('authenticated','public.inspect_e4_removal_v2(uuid,uuid,uuid)','execute')
 or has_function_privilege('service_role','public.inspect_e4_removal_v2(uuid,uuid,uuid)','execute')
 then raise exception 'Removal evidence exposed before cutover'; end if;
 l:=gen_random_uuid(); i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Late ordinary writes');
 perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null,2,'l');
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_e4_list_intent_v2(m,op,body);
 select to_jsonb(x) into strict old_archive from public.e4_archive_items x where x.source_item_id=i;
 begin
   perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Late edit',false,1,7,'l');
   raise exception 'Late ordinary edit resurrected purchase' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Item unavailable' then raise; end if;
 end;
 begin
   perform public.apply_item_change(gen_random_uuid(),l,'delete',i,null,null,1);
   raise exception 'Late ordinary deletion accepted as new effect' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Item unavailable' then raise; end if;
 end;
 r:=public.inspect_e4_removal_v2(m,l,i);
 if r->>'status'<>'archived' or r->>'evidence_operation_id'<>op::text
 or (select to_jsonb(x) from public.e4_archive_items x where x.source_item_id=i) is distinct from old_archive
 then raise exception 'Late item proof incorrect'; end if;
 -- A user-confirmed independent add can retain the edited values without
 -- rewriting the old archive. The existing ordered add receipt is stable.
 restored:=gen_random_uuid();restore_op:=gen_random_uuid();
 perform public.add_e4_ordered_item(restore_op,l,restored,'Late edit',false,7,'l','2026-11-29T00:00:00Z');
 perform public.add_e4_ordered_item(restore_op,l,restored,'Late edit',false,7,'l','2026-11-29T00:00:00Z');
 if restored=i or (select count(*) from public.shopping_items where id=restored and deleted_at is null and quantity=7)<>1
 or (select to_jsonb(x) from public.e4_archive_items x where x.source_item_id=i) is distinct from old_archive
 then raise exception 'Independent late edit recovery changed archive'; end if;
 -- A later type change on an already removed oneoff must be reconciled,
 -- never applied to the old ID. Restoration is a separate 4.3 decision.
 l:=gen_random_uuid();i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Late kind','oneoff');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'One',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_e4_list_intent_v2(m,op,body);
 begin
   perform public.apply_e4_list_metadata(gen_random_uuid(),l,1,null,'permanent',null);
   raise exception 'Late type edit resurrected list' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'List unavailable' then raise; end if;
 end;
 r:=public.inspect_e4_removal_v2(m,l,null);
 if r->>'status'<>'deleted' or r->>'evidence_operation_id'<>op::text then raise exception 'Late list fate proof missing'; end if;
 -- Historical rows without v2 provenance are not guessed.
 l:=gen_random_uuid();i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Unproven removal');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Unknown',false,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;
 update public.shopping_items set deleted_at=now(),version=2 where id=i;
 r:=public.inspect_e4_removal_v2(m,l,i);
 if r->>'status'<>'unknown' or r ? 'evidence_operation_id' then raise exception 'Unknown removal inferred'; end if;
 -- Scenario 7: same-name creation and cancellation of an unsent old
 -- deletion, in both orders. Two identities persist until explicit choice.
 foreach cancel_first in array array[true,false] loop
   l:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Name pair '||l::text);
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',false,null);
   cancel_op:=gen_random_uuid();original_delete:=gen_random_uuid();
   cancel_payload:=jsonb_build_object('operation_id',original_delete,'list_id',l,'item_id',i,'kind','delete','expected_version',1);
   if cancel_first then perform public.cancel_e4_item_delete(cancel_op,cancel_payload); end if;
   perform public.apply_item_change(gen_random_uuid(),l,'add',j,'Milk',false,null);
   if not cancel_first then perform public.cancel_e4_item_delete(cancel_op,cancel_payload); end if;
   if (select count(*) from public.shopping_items where list_id=l and deleted_at is null and name='Milk')<>2
   then raise exception 'Same-name items silently merged'; end if;
   perform public.resolve_e4_item_name_conflict(gen_random_uuid(),l,i,1,j,1,'Milk extra');
   if (select count(*) from public.shopping_items where list_id=l and deleted_at is null)<>2
   or not exists(select from public.shopping_items where id=j and name='Milk extra' and deleted_at is null)
   then raise exception 'Explicit name resolution lost purchase'; end if;
 end loop;
 -- Pending completion on one merge scope blocks dependent merge, not a
 -- third list. After explicit replan no old choice can execute.
 l:=gen_random_uuid();t:=gen_random_uuid();independent:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();k:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Pending source'),(t,actor,'Pending target'),(independent,actor,'Unrelated');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',false,null);
 perform public.apply_item_change(gen_random_uuid(),t,'add',j,'Tea',false,null);
 perform public.apply_item_change(gen_random_uuid(),independent,'add',k,'Bread',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Milk',false,1,3,'l');
 r:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'conflict' then raise exception 'Completion conflict not retained'; end if;
 m:=(shoppingapp_sync.capture_list(l)).marker;mt:=(shoppingapp_sync.capture_list(t)).marker;n2:=gen_random_uuid();op2:=shoppingapp_sync.operation_key(actor,m,n2);
 body2:=shoppingapp_sync.test_payload(l,m,'merge',n2);
 body2:=body2||jsonb_build_object('target',jsonb_build_object('list_id',t,'marker',mt),
   'expected',(body2->'expected')||jsonb_build_object('target',shoppingapp_sync.test_payload(t,mt,'merge',n2)->'expected'->'source'),'merge_choices','{}'::jsonb);
 r:=public.apply_e4_list_intent_v2(m,op2,body2);
 if r->>'state'<>'conflict' or r->>'effects'<>'0' or not exists(select from public.shopping_items where id=i and deleted_at is null)
 then raise exception 'Pending completion was overtaken'; end if;
 c:=r->'conflicts'->0;
 r:=public.resolve_e4_list_conflict_v2(m,op2,n2,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'replan_merge','{}');
 if r->>'state'<>'cancelled' then raise exception 'Blocked merge not safely abandoned'; end if;
 m:=(shoppingapp_sync.capture_list(independent)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 r:=public.apply_e4_list_intent_v2(m,op,shoppingapp_sync.test_payload(independent,m,'all_purchased',n));
 if r->>'state'<>'done' or not exists(select from public.e4_archive_items where source_item_id=k)
 then raise exception 'Unrelated list was blocked'; end if;
 -- GC does not touch confirmed archive, cannot resurrect a collected
 -- operation, and does not invent a proof for a lost origin.
 l:=gen_random_uuid();i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'GC archive');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Retained',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_e4_list_intent_v2(m,op,body);
 select to_jsonb(x) into strict old_archive from public.e4_archive_items x where x.source_item_id=i;
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days' where owner_id=actor and marker=m;
 update shoppingapp_sync.intent set terminal_at=now()-interval '100 days' where owner_id=actor and operation_id=op;
 r:=public.inspect_e4_removal_v2(m,l,i);
 if r->>'status'<>'archived' or r->>'expired'<>'true' then raise exception 'Expired retained proof unavailable'; end if;
 perform shoppingapp_sync.collect();
 if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=op)
 or (select to_jsonb(x) from public.e4_archive_items x where x.source_item_id=i) is distinct from old_archive
 or (public.inspect_e4_removal_v2(m,l,i))->>'status'<>'unknown'
 then raise exception 'GC changed archive or fabricated proof'; end if;
 begin
   perform public.apply_e4_list_intent_v2(m,op,body);
   raise exception 'Collected operation revived' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Origin unavailable' then raise; end if;
 end;
end;
$$;


-- Explicit resolution after origin expiry cannot renew a dependent list
-- deletion: the current list fate needs its own confirmed decision.
do $$
declare
 actor uuid:=auth.uid();
 l uuid:=gen_random_uuid(); i uuid:=gen_random_uuid();
 m uuid; n uuid:=gen_random_uuid(); op uuid;
 body jsonb; r jsonb; c jsonb;
begin
 insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Expired dependent deletion','oneoff');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Before',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;op:=shoppingapp_sync.operation_key(actor,m,n);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 perform public.apply_item_change(gen_random_uuid(),l,'update',i,'After',true,1);
 r:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'conflict' then raise exception 'Initial item conflict missing'; end if;
 c:=r->'conflicts'->0;
 update shoppingapp_sync.origin set issued_at=now()-interval '100 days' where owner_id=actor and marker=m;
 r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'archive','{}');
 if r->>'state'<>'partial' or not exists(select from public.shopping_lists where id=l and deleted_at is null)
 or not exists(select from public.e4_archive_items where source_item_id=i and name='After')
 or r->'conflicts'->0->>'subject_kind'<>'list'
 then raise exception 'Expired intention implicitly deleted list'; end if;
 c:=r->'conflicts'->0;
 r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'delete','{}');
 if r->>'state'<>'done' or not exists(select from public.shopping_lists where id=l and deleted_at is not null)
 or (select count(*) from public.e4_archive_items where source_item_id=i)<>1
 then raise exception 'Explicit current list deletion failed'; end if;
end;
$$;

-- Final 4.2 coverage audit: explicit delete vs new purchase, distinct
-- archive snapshots in both arrival orders, changed purchase marks and
-- completion after a real merge. All use the actual v2 entrypoints.
do $$
declare
 actor uuid:=auth.uid();
 l uuid; t uuid; i uuid; j uuid;
 m uuid; m2 uuid; n uuid; n2 uuid; op uuid; op2 uuid;
 body jsonb; body2 jsonb; r jsonb; c jsonb;
 archive_before jsonb; newer_first boolean; keep_new boolean;
 moved_id uuid; choice_now text;
begin
 -- Scenario 1: a delete-list operation must not erase a later independent
 -- purchase without explicit consent. Both user choices are tested.
 foreach keep_new in array array[true,false] loop
   l:=gen_random_uuid();i:=gen_random_uuid();j:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Delete vs new '||l::text);
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Original',false,null);
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
   body:=shoppingapp_sync.test_payload(l,m,'delete_list',n);
   perform public.apply_item_change(gen_random_uuid(),l,'add',j,'New purchase',false,null);
   r:=public.apply_e4_list_intent_v2(m,op,body);
   if r->>'state'<>'partial' or r->'objects'->0->>'item_id' is distinct from i::text
   or not exists(select from public.shopping_items where id=j and deleted_at is null)
   or not exists(select from public.shopping_lists where id=l and deleted_at is null)
   then raise exception 'Delete list erased an unaccounted purchase'; end if;
   select value into strict c from jsonb_array_elements(r->'conflicts') where value->>'subject_id'=j::text;
   choice_now:=case when keep_new then 'preserve' else 'delete' end;
   r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),choice_now,'{}');
   if keep_new then
     select value into strict c from jsonb_array_elements(r->'conflicts') where value->>'subject_kind'='list';
     r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'preserve','{}');
   end if;
   if r->>'state'<>'done' or (select deleted_at is null from public.shopping_items where id=j) is distinct from keep_new
   or (select deleted_at is null from public.shopping_lists where id=l) is distinct from keep_new
   or exists(select from public.e4_archive_items where source_item_id in(i,j))
   then raise exception 'Explicit delete-list decision failed'; end if;
 end loop;
 -- Scenario 3/9/10: different versions of the same purchase, both orders.
 -- An old request arriving first cannot silently archive a newer quantity;
 -- once a version is confirmed, later competing requests cannot change it.
 foreach newer_first in array array[true,false] loop
   l:=gen_random_uuid();i:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Archive versions '||l::text);
   perform public.apply_e4_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null,2,'l');
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
   body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
   perform public.apply_e4_item_change(gen_random_uuid(),l,'update',i,'Milk',true,1,3,'l');
   m2:=(shoppingapp_sync.capture_list(l)).marker;n2:=gen_random_uuid();op2:=shoppingapp_sync.operation_key(actor,m2,n2);
   body2:=shoppingapp_sync.test_payload(l,m2,'all_purchased',n2);
   if newer_first then
     r:=public.apply_e4_list_intent_v2(m2,op2,body2);
     if r->>'state'<>'done' then raise exception 'New snapshot not archived'; end if;
     select to_jsonb(x) into strict archive_before from public.e4_archive_items x where x.source_item_id=i;
     r:=public.apply_e4_list_intent_v2(m,op,body);
     if r->>'state'<>'done' or r->'objects'->0->>'provenance'<>'archive_priority'
     or not exists(select from shoppingapp_internal.account_feed_events where account_id=actor and entity_id=i
       and semantics->>'operation_id'=op::text and semantics->>'event_reason'='archived')
     then raise exception 'Older archive did not yield with notice'; end if;
   else
     r:=public.apply_e4_list_intent_v2(m,op,body);
     if r->>'state'<>'conflict' or exists(select from public.e4_archive_items where source_item_id=i)
     then raise exception 'Stale archive applied without decision'; end if;
     c:=r->'conflicts'->0;
     r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'archive','{}');
     if r->>'state'<>'done' then raise exception 'Explicit current archive failed'; end if;
     select to_jsonb(x) into strict archive_before from public.e4_archive_items x where x.source_item_id=i;
     r:=public.apply_e4_list_intent_v2(m2,op2,body2);
     if r->>'state'<>'done' or r->'objects'->0->>'provenance'<>'equivalent'
     then raise exception 'Equivalent newer archive not recognized'; end if;
   end if;
   if (select count(*) from public.e4_archive_items where source_item_id=i)<>1
   or (select to_jsonb(x) from public.e4_archive_items x where x.source_item_id=i) is distinct from archive_before
   or (archive_before->>'quantity')::numeric is distinct from 3::numeric
   then raise exception 'Different archive versions changed confirmed archive'; end if;
 end loop;
 -- Scenario 2: a changed mark changes marked_only outcome, but not the
 -- result of all_purchased. The latter must not invent a conflict.
 foreach newer_first in array array[true,false] loop
   l:=gen_random_uuid();i:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Mark change '||l::text);
   perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',false,null);
   m:=(shoppingapp_sync.capture_list(l)).marker;n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);
   body:=shoppingapp_sync.test_payload(l,m,case when newer_first then 'marked_only' else 'all_purchased' end,n);
   perform public.apply_item_change(gen_random_uuid(),l,'update',i,'Milk',true,1);
   r:=public.apply_e4_list_intent_v2(m,op,body);
   if newer_first then
     if r->>'state'<>'conflict' or not exists(select from public.shopping_items where id=i and purchased and deleted_at is null)
     then raise exception 'Changed mark silently discarded'; end if;
     c:=r->'conflicts'->0;
     r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'archive','{}');
   end if;
   if r->>'state'<>'done' or (select count(*) from public.e4_archive_items where source_item_id=i)<>1
   then raise exception 'Mark equivalence or resolution failed'; end if;
 end loop;
 -- Scenario 8, reverse order: a confirmed merge cannot be undone by an
 -- older completion request for its source. Its new destination survives.
 l:=gen_random_uuid();t:=gen_random_uuid();i:=gen_random_uuid();
 insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Reverse source'),(t,actor,'Reverse target');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Moved purchase',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;m2:=(shoppingapp_sync.capture_list(t)).marker;
 n:=gen_random_uuid();n2:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,m,n);op2:=shoppingapp_sync.operation_key(actor,m,n2);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 body2:=shoppingapp_sync.test_payload(l,m,'merge',n2);
 body2:=body2||jsonb_build_object('target',jsonb_build_object('list_id',t,'marker',m2),
 'expected',(body2->'expected')||jsonb_build_object('target',shoppingapp_sync.test_payload(t,m2,'merge',n2)->'expected'->'source'),'merge_choices','{}'::jsonb);
 r:=public.apply_e4_list_intent_v2(m,op2,body2);
 moved_id:=(r->'objects'->0->>'destination_item_id')::uuid;
 if r->>'state'<>'done' or moved_id is null or moved_id=i then raise exception 'Reverse merge failed'; end if;
 r:=public.apply_e4_list_intent_v2(m,op,body);
 if r->>'state'<>'conflict' or not exists(select from public.shopping_items where id=moved_id and list_id=t and deleted_at is null)
 or exists(select from public.e4_archive_items where source_item_id=i)
 then raise exception 'Late completion changed merged data'; end if;
end;
$$;


-- 4.3 real recovery: a permanent completion loses its list to a separate
-- explicit deletion. Resolve the item and then the distinct list conflict.
do $$
declare
 actor uuid:=auth.uid();
 l uuid:=gen_random_uuid(); i uuid:=gen_random_uuid(); collision uuid:=gen_random_uuid();
 m uuid; n uuid:=gen_random_uuid(); nd uuid:=gen_random_uuid(); op uuid; delop uuid;
 body jsonb; delbody jsonb; r jsonb; c jsonb; replay jsonb; old_row jsonb;
 new_id uuid; dn uuid:=gen_random_uuid(); details jsonb;
begin
 insert into public.shopping_lists(id,owner_id,name,kind) values(l,actor,'Recovery original','permanent');
 perform public.apply_item_change(gen_random_uuid(),l,'add',i,'Milk',true,null);
 m:=(shoppingapp_sync.capture_list(l)).marker;
 op:=shoppingapp_sync.operation_key(actor,m,n); delop:=shoppingapp_sync.operation_key(actor,m,nd);
 body:=shoppingapp_sync.test_payload(l,m,'all_purchased',n);
 delbody:=shoppingapp_sync.test_payload(l,m,'delete_list',nd);
 r:=public.apply_e4_list_intent_v2(m,delop,delbody);
 if r->>'state'<>'done' then raise exception 'Recovery fixture delete failed'; end if;
 select to_jsonb(x) into strict old_row from public.shopping_lists x where id=l;
 r:=public.apply_e4_list_intent_v2(m,op,body);
 c:=r->'conflicts'->0;
 if c->>'subject_kind'<>'item' then raise exception 'Expected item conflict'; end if;
 r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,gen_random_uuid(),'accept_current','{}');
 c:=r->'conflicts'->0;
 if c->>'subject_kind'<>'list' or not (c->'choices' ? 'restore_list')
 then raise exception 'Explicit list recovery not offered'; end if;
 insert into public.shopping_lists(id,owner_id,name) values(collision,actor,'Recovery original');
 set local role authenticated;
 begin
   perform public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,dn,'restore_list','{}');
   raise exception 'Recovery merged a name collision' using errcode='XX000';
 exception when unique_violation then null;
 end;
 reset role;
 if exists(select from shoppingapp_sync.decision where owner_id=actor and operation_id=op and choice='restore_list')
 or exists(select from shoppingapp_sync.list_result where owner_id=actor and operation_id=op)
 then raise exception 'Failed recovery left a receipt'; end if;
 details:='{"name":"Recovered independently","kind":"oneoff"}';
 set local role authenticated;
 r:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,dn,'restore_list',details);
 replay:=public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,dn,'restore_list',details);
 begin
   perform public.resolve_e4_list_conflict_v2(m,op,n,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,dn,'restore_list','{"name":"Changed"}');
   raise exception 'Changed recovery replay accepted' using errcode='XX000';
 exception when object_not_in_prerequisite_state then null;
 end;
 reset role;
 select (value->'result'->>'new_list_id')::uuid into new_id from jsonb_array_elements(r->'decisions') where value->>'choice'='restore_list';
 if r->>'state'<>'done' or replay is distinct from r or new_id is null or new_id=l or new_id=collision
 or not exists(select from public.shopping_lists where id=new_id and owner_id=actor and name='Recovered independently' and kind='oneoff' and deleted_at is null)
 or (select count(*) from public.shopping_lists where owner_id=actor and name='Recovered independently')<>1
 or (select to_jsonb(x) from public.shopping_lists x where id=l) is distinct from old_row
 or exists(select from public.shopping_items where list_id=new_id)
 or exists(select from public.e4_archive_items where source_item_id=i)
 then raise exception 'Independent list recovery/replay failed'; end if;
end;
$$;

set constraints all immediate;
rollback;
