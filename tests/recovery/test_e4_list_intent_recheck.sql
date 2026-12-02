-- Isolated PostgreSQL only. Payloads, list IDs and all effects are fixtures.
begin;

create function pg_temp.intent_payload(source_id uuid, marker uuid, mode text, nonce uuid)
returns jsonb language sql as $$
 select jsonb_build_object('nonce',nonce,'mode',mode,
   'source',jsonb_build_object('list_id',source_id,'marker',marker),
   'item_dependencies','{}'::jsonb,
   'expected',jsonb_build_object('source',jsonb_build_object('name',o.snapshot->'name','kind',o.snapshot->'kind',
     'items',coalesce((select jsonb_object_agg(value->>'id',value-array['id','created_at'])
       from jsonb_array_elements(o.snapshot->'items')),'{}'::jsonb))))
 from shoppingapp_sync.origin o where o.owner_id=auth.uid() and o.marker=intent_payload.marker and o.list_id=source_id
$$;

do $$
declare
 actor uuid:=gen_random_uuid();
 other uuid:=gen_random_uuid();
 source_id uuid:=gen_random_uuid();
 target_id uuid:=gen_random_uuid();
 independent_id uuid:=gen_random_uuid();
 changed_item uuid:=gen_random_uuid();
 same_item uuid:=gen_random_uuid();
 target_item uuid:=gen_random_uuid();
 marker uuid;
 mt uuid;
 n uuid:=gen_random_uuid();
 nm uuid:=gen_random_uuid();
 op uuid;
 merge_op uuid;
 body jsonb;
 merge_body jsonb;
 receipt jsonb;
 retry jsonb;
 conflict jsonb;
 previously_archived jsonb;
 iid uuid;
 ordinary uuid;
 independent uuid;
begin
 if not has_function_privilege('authenticated','public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)','execute')
 or has_function_privilege('anon','public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)','execute')
 or has_function_privilege('service_role','public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)','execute')
 or has_function_privilege('authenticated','shoppingapp_sync.execute_proven_merge_v2(shoppingapp_sync.intent,jsonb,jsonb)','execute')
 then raise exception '061 ACL mismatch'; end if;
 insert into auth.users(id) values(actor),(other);
 perform set_config('request.jwt.claim.sub',actor::text,true);
 insert into public.shopping_lists(id,owner_id,name) values
   (source_id,actor,'Completion source'),(target_id,actor,'Merge target'),(independent_id,actor,'Independent');
 perform public.apply_e4_item_change(gen_random_uuid(),source_id,'add',changed_item,'Milk',true,null,2,'l');
 perform public.apply_e4_item_change(gen_random_uuid(),source_id,'add',same_item,'Bread',true,null,1,'pack');
 marker:=(shoppingapp_sync.capture_list(source_id)).marker;
 op:=shoppingapp_sync.operation_key(actor,marker,n);
 body:=pg_temp.intent_payload(source_id,marker,'all_purchased',n);
 perform public.apply_e4_item_change(gen_random_uuid(),source_id,'update',changed_item,'Milk',true,1,3,'l');
 receipt:=public.apply_e4_list_intent_v2(marker,op,body);
 conflict:=receipt->'conflicts'->0;
 previously_archived:=receipt->'objects'->0;
 if receipt->>'state'<>'partial' or previously_archived->>'outcome'<>'archived' or conflict->>'subject_id'<>changed_item::text
 then raise exception 'Expected one archived item and one conflict: %',receipt; end if;
 perform set_config('request.jwt.claim.sub',other::text,true);
 begin
   perform public.recheck_e4_list_intent_v2(marker,op,n,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint);
   raise exception 'Foreign recheck succeeded';
 exception when invalid_parameter_value then null;
 end;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 retry:=public.recheck_e4_list_intent_v2(marker,op,n,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint+1);
 if retry is distinct from receipt then raise exception 'Stale conflict revision changed receipt'; end if;
 perform public.apply_e4_item_change(gen_random_uuid(),source_id,'update',changed_item,'Milk',true,2,2,'l');
 retry:=public.recheck_e4_list_intent_v2(marker,op,n,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint);
 if retry->>'state'<>'done' or not retry->'objects' @> jsonb_build_array(previously_archived) or
   (select count(*) from public.e4_archive_completions where owner_id=actor and operation_id=op)<>1 or
   (select count(*) from public.e4_archive_items x join public.e4_archive_completions y on y.id=x.completion_id
      where y.owner_id=actor and y.operation_id=op)<>2
 then raise exception 'Recheck duplicated or changed confirmed archive: %',retry; end if;
 if public.recheck_e4_list_intent_v2(marker,op,n,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint)
   is distinct from retry then raise exception 'Terminal recheck replay changed'; end if;

 -- A new draft captures an empty origin, sends exactly its original child,
 -- then applies the saved completion while an independent addition exists.
 iid:=gen_random_uuid(); ordinary:=gen_random_uuid(); independent:=gen_random_uuid();
 marker:=(shoppingapp_sync.capture_list(source_id)).marker;
 n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,marker,n);
 body:=pg_temp.intent_payload(source_id,marker,'all_purchased',n);
 perform public.add_e4_ordered_item(ordinary,source_id,iid,'Original draft item',true,null,null,clock_timestamp());
 body:=jsonb_set(body,'{item_dependencies}',jsonb_build_object(source_id::text,jsonb_build_object(iid::text,jsonb_build_array(ordinary))));
 body:=jsonb_set(body,'{expected,source,items}',jsonb_build_object(iid::text,
    jsonb_build_object('version',1,'name','Original draft item','purchased',true,'quantity',null,'unit',null)));
 perform public.apply_item_change(gen_random_uuid(),source_id,'add',independent,'Independent item',false,null);
 receipt:=public.apply_e4_list_intent_v2(marker,op,body);
 if receipt->>'state'<>'done' or jsonb_array_length(receipt->'objects')<>1 or
   not exists(select from public.shopping_items where id=independent and deleted_at is null) or
   public.apply_e4_list_intent_v2(marker,op,body) is distinct from receipt
 then raise exception 'Draft chain replay or scope mismatch: %',receipt; end if;

 -- A merge must wait behind a completion. After zero-effect cancellation
 -- and a version-only target edit the original merge can proceed.
 perform public.apply_e4_item_change(gen_random_uuid(),target_id,'add',target_item,'Tea',false,null,1,'pack');
 marker:=(shoppingapp_sync.capture_list(source_id)).marker;
 n:=gen_random_uuid();op:=shoppingapp_sync.operation_key(actor,marker,n);
 body:=pg_temp.intent_payload(source_id,marker,'all_purchased',n);
 perform public.apply_e4_item_change(gen_random_uuid(),source_id,'update',independent,'Independent item',false,1,3,'l');
 receipt:=public.apply_e4_list_intent_v2(marker,op,body);
 if receipt->>'state'<>'conflict' or receipt->>'effects'<>'0' then raise exception 'Completion dependency fixture: %',receipt; end if;
 mt:=(shoppingapp_sync.capture_list(target_id)).marker;
 iid:=(shoppingapp_sync.capture_list(source_id)).marker;
 merge_op:=shoppingapp_sync.operation_key(actor,iid,nm);
 merge_body:=pg_temp.intent_payload(source_id,iid,'merge',nm);
 merge_body:=merge_body||jsonb_build_object('target',jsonb_build_object('list_id',target_id,'marker',mt),
   'expected',(merge_body->'expected')||jsonb_build_object('target',pg_temp.intent_payload(target_id,mt,'merge',nm)->'expected'->'source'),
   'merge_choices','{}'::jsonb);
 receipt:=public.apply_e4_list_intent_v2(iid,merge_op,merge_body);
 conflict:=receipt->'conflicts'->0;
 if receipt->>'effects'<>'0' or conflict->'choices'<>'["replan_merge"]'::jsonb
 then raise exception 'Merge overtook dependency: %',receipt; end if;
 if public.recheck_e4_list_intent_v2(iid,merge_op,nm,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint)
   is distinct from receipt then raise exception 'Recheck overtook dependency'; end if;
 perform public.apply_item_change(gen_random_uuid(),independent_id,'add',gen_random_uuid(),'Independent progress',false,null);
 perform public.cancel_e4_list_intent_v2(marker,op,body);
 perform public.apply_e4_item_change(gen_random_uuid(),target_id,'update',target_item,'Different tea',false,1,1,'pack');
 retry:=public.recheck_e4_list_intent_v2(iid,merge_op,nm,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint);
 if retry->>'effects'<>'0' or retry->>'state'<>'conflict' or
   (retry->'conflicts'->0->>'revision')::bigint<=(conflict->>'revision')::bigint
 then raise exception 'Semantic merge change was not retained: %',retry; end if;
 conflict:=retry->'conflicts'->0;
 perform public.apply_e4_item_change(gen_random_uuid(),target_id,'update',target_item,'Tea',false,2,1,'pack');
 retry:=public.recheck_e4_list_intent_v2(iid,merge_op,nm,(conflict->>'conflict_id')::uuid,(conflict->>'revision')::bigint);
 if retry->>'state'<>'done' or
   not exists(select from public.shopping_lists where id=source_id and deleted_at is not null) or
   not exists(select from public.shopping_items where list_id=target_id and id<>independent and name='Independent item' and deleted_at is null) or
   not exists(select from public.shopping_items where list_id=independent_id and name='Independent progress' and deleted_at is null)
 then raise exception 'Proven unchanged merge did not execute: %',retry; end if;
 if exists(select from shoppingapp_sync.execution_context where owner_id=actor)
 or exists(select from shoppingapp_sync.evidence_gc_control where singleton and enabled)
 then raise exception 'Execution context or GC changed'; end if;
end;
$$;
rollback;
