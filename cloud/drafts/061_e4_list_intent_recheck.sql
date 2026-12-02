-- SA-4. Add a scoped recheck for an already claimed intention. The old
-- apply/resolve routes retain their behavior. Install only after isolated
-- acceptance and explicit authorization for the target database.
begin;
set local lock_timeout='5s';

do $$
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
 if not found then raise exception '061 requires active v2'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
 if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
 then raise exception '061 requires GC disabled'; end if;
end;
$$;

-- Shared effects writer. Its callers hold the exact original parent and
-- both scopes. The witness supplies only currently proven target versions.
create function shoppingapp_sync.execute_proven_merge_v2(prior shoppingapp_sync.intent,p_plan jsonb,p_target_items jsonb)
returns void language plpgsql set search_path='' as $$
declare
 s uuid:=(prior.payload->'source'->>'list_id')::uuid;
 t uuid:=(prior.payload->'target'->>'list_id')::uuid;
 n uuid:=(prior.payload->>'nonce')::uuid;
 row_now record;
 intended jsonb;
 new_id uuid;
begin
 perform shoppingapp_sync.require_execution(prior);
 -- Remove discarded target duplicates first; then update kept target
 -- rows and copy kept source rows with independent destination IDs.
 for row_now in select key,value from jsonb_each(p_target_items) order by key loop
   select value into intended from jsonb_array_elements(p_plan->'items') where value->>'id'=row_now.key;
   if not found then perform shoppingapp_sync.remove_v2_item(prior,t,row_now.key::uuid,'deleted');
   else
     if (intended-array['id','created_at','deleted','source_list_id','version']) is distinct from (row_now.value-'version') then
       perform public.apply_e4_item_change(gen_random_uuid(),t,'update',row_now.key::uuid,intended->>'name',
        (intended->>'purchased')::boolean,(row_now.value->>'version')::bigint,(intended->>'quantity')::numeric,intended->>'unit');
     end if;
     perform shoppingapp_sync.record_object_result(prior.marker,prior.operation_id,n,t,row_now.key::uuid,'preserved',null,null,null);
   end if;
 end loop;
 for row_now in select key,value from jsonb_each(prior.payload->'expected'->'source'->'items') order by key loop
   select value into intended from jsonb_array_elements(p_plan->'items') where value->>'id'=row_now.key;
   if found then
     new_id:=gen_random_uuid();
     perform public.add_e4_ordered_item(gen_random_uuid(),t,new_id,intended->>'name',(intended->>'purchased')::boolean,
      (intended->>'quantity')::numeric,intended->>'unit',(intended->>'created_at')::timestamptz);
     perform shoppingapp_sync.remove_v2_item(prior,s,row_now.key::uuid,'moved',new_id);
   else perform shoppingapp_sync.remove_v2_item(prior,s,row_now.key::uuid,'deleted'); end if;
 end loop;
 perform shoppingapp_sync.remove_v2_list(prior,s,t);
 perform shoppingapp_sync.record_list_result(prior.marker,prior.operation_id,n,t,'preserved',null);
 perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,n);
end;
$$;

create or replace function shoppingapp_sync.apply_merge_v2(prior shoppingapp_sync.intent,p_plan jsonb)
returns void language plpgsql set search_path='' as $$
declare
 s uuid:=(prior.payload->'source'->>'list_id')::uuid;
 t uuid:=(prior.payload->'target'->>'list_id')::uuid;
 n uuid:=(prior.payload->>'nonce')::uuid;
 live jsonb;
 current_expected jsonb;
 scope_name text;
 lid uuid;
begin
 live:=shoppingapp_sync.observe_scope(prior);
 -- A dependent merge may not overtake another unresolved destructive
 -- operation on either of its lists. Its own zero-effect replan remains
 -- possible, and unrelated lists are never blocked.
 if exists(select from shoppingapp_sync.intent i where i.owner_id=prior.owner_id and i.operation_id<>prior.operation_id
      and i.terminal_at is null and i.payload->>'mode'<>'merge'
      and i.payload->'source'->>'list_id' in (s::text,t::text)) then
   perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,n,s,'list',s,'["replan_merge"]'); return;
 end if;
 foreach scope_name in array array['source','target'] loop
   lid:=(prior.payload->scope_name->>'list_id')::uuid;
   current_expected:=jsonb_build_object('name',live->(lid::text)->'name','kind',live->(lid::text)->'kind',
       'items',coalesce((select jsonb_object_agg(key,value-'deleted') from jsonb_each(coalesce(live->(lid::text)->'items','{}')) where value->>'deleted'='false'),'{}'));
   if live->(lid::text)->>'deleted' is distinct from 'false' or current_expected is distinct from prior.payload->'expected'->scope_name then
     perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,n,s,'list',s,'["replan_merge"]'); return;
   end if;
 end loop;
 if exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id) then return; end if;
 perform shoppingapp_sync.execute_proven_merge_v2(prior,p_plan,prior.payload->'expected'->'target'->'items');
end;
$$;

-- No client-provided replacement payload or choice. A conflict CAS is only
-- a wake condition. All equivalence and destructive scope checks are local
-- to the existing authoritative transaction and lock order.
create function public.recheck_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_conflict uuid,p_revision bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 prior shoppingapp_sync.intent;
 c shoppingapp_sync.conflict;
 prepared jsonb;
 plan jsonb;
 live jsonb;
 list_now jsonb;
 expected jsonb;
 live_items jsonb;
 target_items jsonb;
 scope_name text;
 lid uuid;
 source_id uuid;
 target_id uuid;
 entry jsonb;
 base jsonb;
 actual jsonb;
 symbol_at_origin text;
begin
 if actor is null or p_conflict is null or p_revision is null or p_revision<=0 then
   raise exception 'Invalid recheck scope' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor)
 then raise exception 'Account unavailable' using errcode='42501'; end if;
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into c from shoppingapp_sync.conflict
 where owner_id=actor and operation_id=p_operation and conflict_id=p_conflict and revision=p_revision;
 if prior.terminal_at is not null or not found or exists(
   select from shoppingapp_sync.decision where owner_id=actor and operation_id=p_operation and result is null)
 then return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce); end if;

 -- Revalidate the original marker(s), retention and pinned ordinary
 -- dependencies before interpreting any current state. No new origin.
 prepared:=shoppingapp_sync.prepare_list_intent(p_marker,p_operation,prior.payload);
 plan:=prepared->'plan';
 live:=shoppingapp_sync.observe_scope(prior);
 source_id:=(prior.payload->'source'->>'list_id')::uuid;
 target_id:=(prior.payload->'target'->>'list_id')::uuid;
 if prior.payload->>'mode'='merge' then
   if prior.effects<>0 or c.choices<>'["replan_merge"]'::jsonb or exists(
     select from shoppingapp_sync.conflict where owner_id=actor and operation_id=p_operation and conflict_id<>p_conflict)
   or exists(select from shoppingapp_sync.intent i where i.owner_id=actor and i.operation_id<>p_operation
      and i.terminal_at is null and i.payload->>'mode'<>'merge'
      and i.payload->'source'->>'list_id' in (source_id::text,target_id::text))
   then
     perform shoppingapp_sync.release_execution(prior);
     return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
   end if;
   foreach scope_name in array array['source','target'] loop
     lid:=(prior.payload->scope_name->>'list_id')::uuid;
     expected:=prior.payload->'expected'->scope_name;
     list_now:=live->(lid::text);
     select o.snapshot->>'symbol' into symbol_at_origin from shoppingapp_sync.origin o
     where o.owner_id=actor and o.marker=(prior.payload->scope_name->>'marker')::uuid and o.list_id=lid;
     live_items:=coalesce((select jsonb_object_agg(key,value-'deleted')
       from jsonb_each(coalesce(list_now->'items','{}')) where value->>'deleted'='false'),'{}');
     -- Same UUIDs and all result-determining fields, including creation
     -- timestamps used for order. Only a monotonic item version may differ.
     if list_now->>'deleted' is distinct from 'false' or list_now->'name' is distinct from expected->'name'
       or list_now->'kind' is distinct from expected->'kind' or symbol_at_origin is null
       or not exists(select from public.shopping_lists l where l.id=lid and l.owner_id=actor and l.symbol=symbol_at_origin)
       or exists(select from jsonb_each(expected->'items') e full join jsonb_each(live_items) a using(key)
         where e.key is null or a.key is null or (e.value-'version') is distinct from (a.value-'version')
         or (a.value->>'version')::bigint < (e.value->>'version')::bigint)
       or exists(select from jsonb_array_elements(prepared->scope_name->'items') e(value)
         left join public.shopping_items i on i.id=(e.value->>'id')::uuid and i.list_id=lid
         where i.created_at is distinct from (e.value->>'created_at')::timestamptz)
     then
       perform shoppingapp_sync.publish_conflict(p_marker,p_operation,p_nonce,c.list_id,c.subject_kind,c.subject_id,c.choices);
       perform shoppingapp_sync.release_execution(prior);
       return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
     end if;
     if scope_name='target' then target_items:=live_items; end if;
   end loop;
   perform shoppingapp_sync.clear_v2_conflict(prior,c.list_id,c.subject_kind,c.subject_id);
   perform shoppingapp_sync.execute_proven_merge_v2(prior,plan,target_items);
 else
   list_now:=live->(source_id::text);
   if list_now->>'deleted'='false' and
     (list_now->'kind' is distinct from prior.payload->'expected'->'source'->'kind'
      or list_now->'name' is distinct from prior.payload->'expected'->'source'->'name') then
     perform shoppingapp_sync.release_execution(prior);
     return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
   end if;
   -- A disappeared item conflict may be resumed only if its original
   -- plan again applies, or the existing writer proves the same removal
   -- or archive priority. Keep any unrelated partial effects.
   for entry in select value from jsonb_array_elements(plan->'items')
     order by value->'snapshot'->>'created_at',value->>'item_id'
   loop
     lid:=(entry->>'item_id')::uuid;
     if not exists(select from shoppingapp_sync.conflict where owner_id=actor and operation_id=p_operation
       and list_id=source_id and subject_kind='item' and subject_id=lid) then continue; end if;
     base:=prior.payload->'expected'->'source'->'items'->(lid::text);
     actual:=list_now->'items'->(lid::text);
     if list_now->>'deleted'='false' and list_now->'kind'=prior.payload->'expected'->'source'->'kind'
       and list_now->'name'=prior.payload->'expected'->'source'->'name'
       and actual->>'deleted'='false' and (actual->>'version')::bigint >= (base->>'version')::bigint
       and (actual-array['deleted','version','purchased'])=(base-array['version','purchased'])
       and (prior.payload->>'mode' not in ('marked_only','archive_purchased') or actual->'purchased'=base->'purchased')
     then
       perform shoppingapp_sync.clear_v2_conflict(prior,source_id,'item',lid);
       perform shoppingapp_sync.apply_completion_item(prior,entry);
     else
       perform shoppingapp_sync.apply_completion_item(prior,entry);
     end if;
   end loop;
   -- Only the technical list choice is automatically cleared. Existing
   -- user preserve/restore/delete choices keep their established meaning.
   if list_now->>'deleted'='false' and list_now->'kind'=prior.payload->'expected'->'source'->'kind'
     and list_now->'name'=prior.payload->'expected'->'source'->'name'
     and (plan->>'list_outcome'='preserve' or not exists(
       select from jsonb_each(list_now->'items') where value->>'deleted'='false'))
     and exists(
       select from shoppingapp_sync.conflict where owner_id=actor and operation_id=p_operation and list_id=source_id
       and subject_kind='list' and choices='["reconcile"]'::jsonb)
   then perform shoppingapp_sync.clear_v2_conflict(prior,source_id,'list',source_id); end if;
   perform shoppingapp_sync.finish_completion_v2(prior);
 end if;
 perform shoppingapp_sync.release_execution(prior);
 return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
end;
$$;

revoke all on function shoppingapp_sync.execute_proven_merge_v2(shoppingapp_sync.intent,jsonb,jsonb),
 public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint) from public,anon,authenticated,service_role;
grant execute on function public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint) to authenticated;
do $$
begin
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
 if exists(select from unnest(array['anon','service_role']) r
   where has_function_privilege(r,'public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)','execute'))
 or not has_function_privilege('authenticated','public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)','execute')
 or exists(select from shoppingapp_sync.execution_context)
 then raise exception '061 postflight mismatch'; end if;
end;
$$;
notify pgrst,'reload schema';
commit;
