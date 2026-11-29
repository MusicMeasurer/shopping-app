-- Exact user expectation and derived outcomes. No destructive apply.
begin;
insert into auth.users(id) values ('48000000-0000-4000-8000-000000000091');
insert into public.shopping_lists(id,owner_id,name,kind) values
 ('48000000-0000-4000-8000-000000000092','48000000-0000-4000-8000-000000000091','Plan source','oneoff'),
 ('48000000-0000-4000-8000-000000000093','48000000-0000-4000-8000-000000000091','Plan target','permanent');
update shoppingapp_sync.protocol set phase='v2' where singleton;
select set_config('request.jwt.claim.sub','48000000-0000-4000-8000-000000000091',true);
do $$
declare
 actor uuid := auth.uid();
 l uuid := '48000000-0000-4000-8000-000000000092';
 t uuid := '48000000-0000-4000-8000-000000000093';
 a uuid := gen_random_uuid();
 b uuid := gen_random_uuid();
 c uuid := gen_random_uuid();
 d uuid := gen_random_uuid();
 fresh uuid := gen_random_uuid();
 ma uuid;
 mt uuid;
 n uuid;
 op uuid;
 base jsonb;
 expected jsonb;
 choice jsonb;
 payload jsonb;
 bad jsonb;
 result jsonb;
 mode_now text;
 expected_archives integer;
 expected_total integer;
 planned_count integer;
 invalid_choice jsonb;
begin
 if has_function_privilege('authenticated','shoppingapp_sync.prepare_list_intent(uuid,uuid,jsonb)','execute')
 or has_function_privilege('service_role','shoppingapp_sync.plan_merge(jsonb,jsonb,jsonb)','execute')
 then raise exception 'Internal preparation exposed'; end if;
 set local role authenticated;
 perform public.apply_e4_item_change(gen_random_uuid(),l,'add',a,'Milk',true,null,2,'l');
 perform public.apply_item_change(gen_random_uuid(),l,'add',b,'Bread',false,null);
 perform public.apply_e4_item_change(gen_random_uuid(),t,'add',c,'MILK',false,null,1,'l');
 perform public.apply_item_change(gen_random_uuid(),t,'add',d,'Tea',true,null);
 reset role;
 ma := (shoppingapp_sync.capture_list(l)).marker;
 mt := (shoppingapp_sync.capture_list(t)).marker;
 -- Construct expected values independently of expected_scope and the planner.
 expected := jsonb_build_object('source',jsonb_build_object('name','Plan source','kind','oneoff','items',
   jsonb_build_object(a::text,jsonb_build_object('version',1,'name','Milk','purchased',true,'quantity',2,'unit','l'),
    b::text,jsonb_build_object('version',1,'name','Bread','purchased',false,'quantity',null,'unit',null))),
  'target',jsonb_build_object('name','Plan target','kind','permanent','items',
   jsonb_build_object(c::text,jsonb_build_object('version',1,'name','MILK','purchased',false,'quantity',1,'unit','l'),
    d::text,jsonb_build_object('version',1,'name','Tea','purchased',true,'quantity',null,'unit',null))));
 -- A different device's new item is not in this confirmed intention.
 set local role authenticated;
 perform public.apply_item_change(gen_random_uuid(),l,'add',fresh,'New independent',false,null);
 reset role;
 base := jsonb_build_object('source',jsonb_build_object('list_id',l,'marker',ma),'item_dependencies','{}'::jsonb);
 for mode_now,expected_archives,expected_total in select * from (values
   ('marked_only',1,2),('all_purchased',2,2),('none_purchased',0,2),
   ('archive_purchased',1,1),('delete_list',0,2)) as v(mode,archives,total)
 loop
   n := gen_random_uuid(); op := shoppingapp_sync.operation_key(actor,ma,n);
   payload := base||jsonb_build_object('mode',mode_now,'nonce',n,'expected',expected-'target');
   result := shoppingapp_sync.prepare_list_intent(ma,op,payload);
   select count(*) into planned_count from jsonb_array_elements(result->'plan'->'items') where value->>'outcome'='archived';
   if planned_count<>expected_archives or jsonb_array_length(result->'plan'->'items')<>expected_total
   or result->'plan'->>'list_outcome' is distinct from (case when mode_now='archive_purchased' then 'preserve' else 'delete' end)
   or exists(select from jsonb_array_elements(result->'plan'->'items') where value->>'item_id'=fresh::text)
   then raise exception 'Wrong completion plan: %',mode_now; end if;
 end loop;
 -- Explicit choices retain target ID, set custom fields and keep the renamed
 -- source duplicate. Unrelated source/target items are unchanged.
 n := gen_random_uuid(); op := shoppingapp_sync.operation_key(actor,ma,n);
 choice := jsonb_build_object(public.e4_item_name_key('Milk'),jsonb_build_object('keep_id',c,
   'custom',jsonb_build_object('quantity',4,'unit','l','purchased',true),
   'renamed',jsonb_build_object(a::text,'Milk extra')));
 payload := base||jsonb_build_object('mode','merge','nonce',n,'target',jsonb_build_object('list_id',t,'marker',mt),
   'expected',expected,'merge_choices',choice);
 result := shoppingapp_sync.prepare_list_intent(ma,op,payload);
 if jsonb_array_length(result->'plan'->'items')<>4
 or result->'plan'->>'source_outcome' is distinct from 'delete'
 or result->'plan'->>'target_kind' is distinct from 'permanent'
 or not exists(select from jsonb_array_elements(result->'plan'->'items') where value->>'id'=c::text
    and value->>'name'='MILK' and value->>'purchased'='true' and (value->>'quantity')::numeric=4)
 or not exists(select from jsonb_array_elements(result->'plan'->'items') where value->>'id'=a::text
    and value->>'name'='Milk extra' and (value->>'quantity')::numeric=2)
 or not exists(select from jsonb_array_elements(result->'plan'->'items') where value->>'id'=b::text and value->>'name'='Bread')
 or not exists(select from jsonb_array_elements(result->'plan'->'items') where value->>'id'=d::text and value->>'name'='Tea')
 then raise exception 'Wrong merge plan'; end if;
 if shoppingapp_sync.prepare_list_intent(ma,op,payload) is distinct from result
 then raise exception 'Plan replay differs'; end if;
 begin
   perform shoppingapp_sync.prepare_list_intent(ma,op,payload||jsonb_build_object('merge_choices','{}'::jsonb));
   raise exception 'Changed merge choice accepted' using errcode='XX000';
 exception when raise_exception then
   if sqlerrm<>'Immutable operation mismatch' then raise; end if;
 end;
 -- Altered/omitted/extra expected rows and list type cannot become evidence.
 for bad in select value from jsonb_array_elements(jsonb_build_array(
  jsonb_set(expected,array['source','items',a::text,'quantity'],'99'::jsonb),
  expected #- array['source','items',b::text],
  jsonb_set(expected,array['source','items',fresh::text],expected->'source'->'items'->(b::text),true),
  jsonb_set(expected,'{source,kind}','"permanent"'::jsonb)
 )) loop
   n := gen_random_uuid(); op := shoppingapp_sync.operation_key(actor,ma,n);
   begin
     perform shoppingapp_sync.prepare_list_intent(ma,op,payload||jsonb_build_object('nonce',n,'expected',bad));
     raise exception 'Invalid expected snapshot accepted' using errcode='XX000';
   exception when object_not_in_prerequisite_state then
     if sqlerrm<>'Expected snapshot not proven; reconciliation required' then raise; end if;
   end;
   if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=op)
   then raise exception 'Rejected expectation left intent'; end if;
 end loop;
 -- Duplicate choices, custom values and renamed source IDs are checked.
 for invalid_choice in select value from jsonb_array_elements(jsonb_build_array(
   '{}'::jsonb,choice||jsonb_build_object('bread',choice->public.e4_item_name_key('Milk')),
   jsonb_set(choice,array[public.e4_item_name_key('Milk'),'keep_id'],to_jsonb(b)),
   jsonb_set(choice,array[public.e4_item_name_key('Milk'),'custom','quantity'],'0'::jsonb),
   jsonb_set(choice,array[public.e4_item_name_key('Milk'),'renamed',a::text],'"Tea"'::jsonb),
   jsonb_set(choice,array[public.e4_item_name_key('Milk'),'renamed'],jsonb_build_object(c::text,'Other'))
 )) loop
   n := gen_random_uuid(); op := shoppingapp_sync.operation_key(actor,ma,n);
   begin
     perform shoppingapp_sync.prepare_list_intent(ma,op,payload||jsonb_build_object('nonce',n,'merge_choices',invalid_choice));
     raise exception 'Invalid merge choice accepted' using errcode='XX000';
   exception when invalid_parameter_value then null;
   end;
   if exists(select from shoppingapp_sync.intent where owner_id=actor and operation_id=op)
   then raise exception 'Rejected choice left intent'; end if;
 end loop;
 if (select count(*) from public.shopping_items where list_id in(l,t) and deleted_at is null)<>5
 or exists(select from public.e4_archive_completions where owner_id=actor)
 or exists(select from shoppingapp_sync.object_result where owner_id=actor)
 then raise exception 'Preparation caused domain effects'; end if;
end;
$$;
rollback;
