-- Disposable 050 receipt and ordinary name-conflict integration. Roll back all fixtures.
begin;
insert into auth.users(id) values ('50000000-0000-4000-8000-000000000001');
select set_config('request.jwt.claim.sub','50000000-0000-4000-8000-000000000001',true);
do $$ begin
 if (select phase from shoppingapp_sync.protocol where singleton)<>'legacy'
 or has_function_privilege('authenticated','public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_function_privilege('anon','shoppingapp_sync.equivalent_recovered_purchase(shoppingapp_sync.intent,shoppingapp_sync.conflict,text)','execute')
 or has_function_privilege('authenticated','shoppingapp_sync.equivalent_recovered_purchase(shoppingapp_sync.intent,shoppingapp_sync.conflict,text)','execute')
 or has_function_privilege('service_role','shoppingapp_sync.equivalent_recovered_purchase(shoppingapp_sync.intent,shoppingapp_sync.conflict,text)','execute')
 then raise exception '050 not closed'; end if;
end $$;
update shoppingapp_sync.protocol set phase='v2' where singleton;
grant execute on function public.apply_e4_list_intent_v2(uuid,uuid,jsonb),
 public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb) to authenticated;
do $$
declare actor uuid:=auth.uid(); l uuid; original uuid; existing uuid; marker uuid; nonce uuid; op uuid;
 body jsonb; c jsonb; receipt jsonb; replay jsonb; decision jsonb; before_row jsonb; before_archive jsonb;
 recovered uuid; amount numeric; scenario text; snapshot jsonb;
begin
 foreach scenario in array array['equal','different-quantity','different-unit','free'] loop
   l:=gen_random_uuid(); original:=gen_random_uuid(); existing:=gen_random_uuid(); nonce:=gen_random_uuid();
   insert into public.shopping_lists(id,owner_id,name) values(l,actor,'Recovery '||scenario);
   perform public.apply_e4_item_change(gen_random_uuid(),l,'add',original,'Milk',true,null,2,'l');
   select o.marker,o.snapshot into marker,snapshot from shoppingapp_sync.capture_list(l) o;
   op:=shoppingapp_sync.operation_key(actor,marker,nonce);
   body:=jsonb_build_object('nonce',nonce,'mode','all_purchased','source',jsonb_build_object('list_id',l,'marker',marker),
     'item_dependencies','{}'::jsonb,'expected',jsonb_build_object('source',jsonb_build_object(
       'name',snapshot->'name','kind',snapshot->'kind','items',(select jsonb_object_agg(value->>'id',value-array['id','created_at']) from jsonb_array_elements(snapshot->'items')))));
   perform public.apply_item_change(gen_random_uuid(),l,'delete',original,null,null,1);
   if scenario<>'free' then
     amount:=case when scenario='different-quantity' then 3 else 2 end;
     perform public.apply_e4_item_change(gen_random_uuid(),l,'add',existing,' MILK ',false,null,amount,case when scenario='different-unit' then 'pack' else 'l' end);
   end if;
   select to_jsonb(x) into before_row from public.shopping_items x where id=existing;
   select coalesce(jsonb_agg(to_jsonb(x) order by x.completion_id,x.ordinal),'[]') into before_archive from public.e4_archive_items x;
   set local role authenticated;
   receipt:=public.apply_e4_list_intent_v2(marker,op,body);
   if receipt->>'state'<>'conflict' then raise exception 'Recovery conflict missing %',scenario; end if;
   c:=receipt->'conflicts'->0;
   receipt:=public.resolve_e4_list_conflict_v2(marker,op,nonce,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,nonce,'restore_purchase','{}');
   replay:=public.resolve_e4_list_conflict_v2(marker,op,nonce,(c->>'conflict_id')::uuid,(c->>'revision')::bigint,nonce,'restore_purchase','{}');
   reset role;
   decision:=receipt->'decisions'->0;
   if receipt->>'state'<>'done' or receipt is distinct from replay or
     (select to_jsonb(x) from public.shopping_items x where id=existing) is distinct from before_row or
     (select coalesce(jsonb_agg(to_jsonb(x) order by x.completion_id,x.ordinal),'[]') from public.e4_archive_items x) is distinct from before_archive
     or not exists(select from public.shopping_items where id=original and deleted_at is not null)
   then raise exception 'Recovery evidence changed % %',scenario,receipt; end if;
   if scenario='equal' then
     if decision->'result'->>'equivalent_item_id' is distinct from existing::text
       or (decision->'result'->'equivalent_snapshot'->>'quantity')::numeric is distinct from 2::numeric
       or exists(select from public.shopping_items where id=(decision->>'new_item_id')::uuid)
       or (select count(*) from public.shopping_items where list_id=l and deleted_at is null)<>1
     then raise exception 'Equivalent recovery created a duplicate %',receipt; end if;
   else
     recovered:=(decision->'result'->>'new_item_id')::uuid;
     if recovered is null or not exists(select from public.shopping_items where id=recovered and list_id=l and deleted_at is null and quantity=2 and unit='l' and not purchased)
       or (select count(*) from public.shopping_items where list_id=l and deleted_at is null)<>(case when scenario='free' then 1 else 2 end)
     then raise exception 'Independent recovery failed %',receipt; end if;
     if scenario<>'free' then
       -- The same ordinary two-version name resolver handles different attributes.
       perform public.resolve_e4_item_name_conflict(gen_random_uuid(),l,existing,1,recovered,1,null);
       if (select count(*) from public.shopping_items where list_id=l and deleted_at is null)<>1
       then raise exception 'Existing name resolver failed'; end if;
     end if;
   end if;
 end loop;
end $$;
set constraints all immediate;
rollback;
