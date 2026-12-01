-- 059 candidate, 5.1-V first server slice: independent list creation and
-- explicit conflict resolution. No client cutover or old intent rewrite.
-- Isolated PostgreSQL only until separate managed-lab authorization.
begin;
set local lock_timeout='5s';

do $$
begin
  perform shoppingapp_sync.assert_gc_operator();
  perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
  if not found then raise exception '059 requires v2'; end if;
  perform shoppingapp_sync.assert_v2_catalog(true);
  perform shoppingapp_sync.assert_gc_collector();
  if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
     or exists(select from shoppingapp_sync.execution_context)
     or to_regprocedure('public.apply_e4_list_sort_v2(uuid,uuid,text)') is null
  then raise exception '059 requires 058, released contexts and GC disabled'; end if;
end;
$$;

-- Unlike a live-list FK, an immutable receipt survives disappearance of the
-- target. Account deletion reclaims all rows. One final decision per conflict.
create table shoppingapp_sync.list_creation_receipt (
  owner_id uuid not null references auth.users(id) on delete cascade,
  operation_id uuid not null,
  parent_operation uuid,
  payload_digest bytea not null check(octet_length(payload_digest)=32),
  result jsonb not null check(jsonb_typeof(result)='object'),
  primary key(owner_id,operation_id),
  foreign key(owner_id,parent_operation) references shoppingapp_sync.list_creation_receipt(owner_id,operation_id)
    on delete cascade
);
-- A rejected command is a terminal result for its nonce, not for the
-- conflict. Exactly one successful child can resolve the conflict.
create unique index list_creation_one_final_decision
  on shoppingapp_sync.list_creation_receipt(owner_id,parent_operation)
  where parent_operation is not null and result->>'outcome'<>'rejected';
alter table shoppingapp_sync.list_creation_receipt enable row level security;
revoke all on shoppingapp_sync.list_creation_receipt from public,anon,authenticated,service_role;

-- Legacy create ledgers have a live-list FK. A durable rejection has no
-- live target requirement. Prevent a rejected 059 nonce being reused through
-- an older create RPC, including after physical removal of the candidate.
create function shoppingapp_sync.guard_list_creation_nonce()
returns trigger language plpgsql set search_path='' as $$
declare saved bytea;
begin
  select payload_digest into saved from shoppingapp_sync.list_creation_receipt
    where owner_id=new.actor_id and operation_id=new.operation_id;
  if found and new.payload_hash is distinct from 'list-equivalence:'||encode(saved,'hex')
    then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
  return new;
end;
$$;
create trigger guard_list_creation_nonce_before_insert before insert on public.e4_list_create_operations
for each row execute function shoppingapp_sync.guard_list_creation_nonce();

create function shoppingapp_sync.list_equivalence_name(p_name text)
returns text language sql immutable strict set search_path='' as $$
 select lower(regexp_replace(p_name,'^[[:space:]]+|[[:space:]]+$','','g'));
$$;

-- Call only within the authenticated RPC's account/order lock. Use the same
-- name lock as 030 and then lock the actual candidate, never choose an
-- arbitrary row among pre-existing legacy duplicates or shared lists.
create function shoppingapp_sync.lock_list_creation_candidate(p_owner uuid,p_name text)
returns public.shopping_lists language plpgsql set search_path='' as $$
declare candidate public.shopping_lists%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('e4-active-name:'||p_owner::text||':'||
    shoppingapp_sync.list_equivalence_name(p_name),0));
  begin
    select l.* into strict candidate from public.shopping_lists l
    where l.owner_id=p_owner and l.deleted_at is null
      and shoppingapp_sync.list_equivalence_name(l.name)=shoppingapp_sync.list_equivalence_name(p_name)
    for update;
  exception when no_data_found then return null;
    when too_many_rows then raise exception 'Ambiguous existing list name' using errcode='55000';
  end;
  if exists(select from public.list_members where list_id=candidate.id and user_id<>p_owner)
    then raise exception 'Personal list unavailable' using errcode='42501'; end if;
  return candidate;
end;
$$;

create function shoppingapp_sync.list_creation_candidate_snapshot(p_list public.shopping_lists)
returns jsonb language sql stable set search_path='' as $$
 select case when p_list.id is null then null else jsonb_build_object(
   'id',p_list.id,'name',p_list.name,'kind',p_list.kind,'symbol',p_list.symbol,'revision',p_list.revision) end;
$$;

create function shoppingapp_sync.lock_list_creation_account(p_owner uuid)
returns void language plpgsql set search_path='' as $$
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'Operation requires READ COMMITTED isolation' using errcode='0A000'; end if;
  perform shoppingapp_sync.require_protocol('v2');
  if p_owner is distinct from auth.uid() then raise exception 'Account unavailable' using errcode='42501'; end if;
  perform 1 from auth.users where id=p_owner for update;
  if not found then raise exception 'Account unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||p_owner::text,0));
end;
$$;

create function shoppingapp_sync.insert_independent_list(p_owner uuid,p_name text,p_kind text,p_symbol text)
returns public.shopping_lists language plpgsql set search_path='' as $$
declare actual public.shopping_lists%rowtype; position_now bigint;
begin
  select coalesce(max(position),-1)+1 into position_now
  from public.shopping_lists where owner_id=p_owner and deleted_at is null;
  insert into public.shopping_lists(owner_id,name,kind,position,symbol)
    values(p_owner,p_name,p_kind,position_now,p_symbol) returning * into actual;
  return actual;
end;
$$;

create function shoppingapp_sync.record_list_creation(p_owner uuid,p_operation uuid,p_parent uuid,
  p_digest bytea,p_actual public.shopping_lists,p_outcome text,p_incoming jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare result_now jsonb;
begin
  result_now:=jsonb_build_object('operation_id',p_operation,'owner_id',p_owner,
    'conflict_operation_id',p_parent,'outcome',p_outcome,'incoming',p_incoming,
    'candidate',shoppingapp_sync.list_creation_candidate_snapshot(p_actual),
    'list_id',p_actual.id,'name',p_actual.name,'kind',p_actual.kind,'symbol',p_actual.symbol,
    'position',p_actual.position,'revision',p_actual.revision,
    'sort_mode',p_actual.sort_mode,'sort_revision',p_actual.sort_revision);
  insert into shoppingapp_sync.list_creation_receipt(owner_id,operation_id,parent_operation,payload_digest,result)
    values(p_owner,p_operation,p_parent,p_digest,result_now);
  -- Reserve the nonce in the old create ledger as well. A mistaken call to
  -- a previous contract cannot use the same nonce for a fresh mutation.
  insert into public.e4_list_create_operations(actor_id,operation_id,list_id,payload_hash,result)
    values(p_owner,p_operation,p_actual.id,'list-equivalence:'||encode(p_digest,'hex'),result_now);
  return result_now;
end;
$$;

create function shoppingapp_sync.reject_list_creation_decision(p_owner uuid,p_operation uuid,p_parent uuid,
  p_digest bytea,p_actual public.shopping_lists,p_reason text,p_incoming jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare result_now jsonb;
begin
  if p_parent is null or p_reason not in ('changed','occupied')
    then raise exception 'Invalid rejection' using errcode='22023'; end if;
  result_now:=jsonb_build_object('operation_id',p_operation,'owner_id',p_owner,
    'conflict_operation_id',p_parent,'outcome','rejected','reason',p_reason,'incoming',p_incoming,
    'candidate',shoppingapp_sync.list_creation_candidate_snapshot(p_actual));
  insert into shoppingapp_sync.list_creation_receipt(owner_id,operation_id,parent_operation,payload_digest,result)
    values(p_owner,p_operation,p_parent,p_digest,result_now);
  return result_now;
end;
$$;

create function public.create_e4_list_equivalent_v2(p_operation uuid,p_name text,p_kind text,p_symbol text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid(); fingerprint bytea; prior shoppingapp_sync.list_creation_receipt%rowtype;
  candidate public.shopping_lists%rowtype; outcome_now text; incoming jsonb;
begin
  if p_operation is null or p_name is null or length(btrim(p_name)) not between 1 and 120
     or p_name !~ '[^[:space:]]' or p_kind is null or p_kind not in ('permanent','oneoff')
     or p_symbol is null or p_symbol not in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊')
  then raise exception 'Invalid list creation' using errcode='22023'; end if;
  perform shoppingapp_sync.lock_list_creation_account(actor);
  incoming:=jsonb_build_object('name',btrim(p_name),'kind',p_kind,'symbol',p_symbol);
  fingerprint:=sha256(convert_to(jsonb_build_array('list-equivalence-create-v1',incoming)::text,'UTF8'));
  select * into prior from shoppingapp_sync.list_creation_receipt where owner_id=actor and operation_id=p_operation;
  if found then
    if prior.payload_digest<>fingerprint or prior.parent_operation is not null
      then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
    return prior.result;
  end if;
  if exists(select from public.e4_list_create_operations where actor_id=actor and operation_id=p_operation)
    then raise exception 'Operation ID already used' using errcode='22023'; end if;
  candidate:=shoppingapp_sync.lock_list_creation_candidate(actor,btrim(p_name));
  if candidate.id is null then
    candidate:=shoppingapp_sync.insert_independent_list(actor,btrim(p_name),p_kind,p_symbol);
    outcome_now:='created';
  elsif candidate.kind=p_kind and candidate.symbol=p_symbol then
    outcome_now:='equivalent';
  else
    outcome_now:='conflict';
  end if;
  return shoppingapp_sync.record_list_creation(actor,p_operation,null,fingerprint,candidate,outcome_now,incoming);
end;
$$;

-- A review is an observation, not a second creation attempt. Old receipts
-- are immutable; the UI obtains a fresh candidate after a stale decision.
create function public.inspect_e4_list_creation_conflict_v2(p_operation uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); prior shoppingapp_sync.list_creation_receipt%rowtype;
  final_row shoppingapp_sync.list_creation_receipt%rowtype; candidate public.shopping_lists%rowtype;
begin
  perform shoppingapp_sync.lock_list_creation_account(actor);
  select * into prior from shoppingapp_sync.list_creation_receipt
    where owner_id=actor and operation_id=p_operation and parent_operation is null;
  if not found or prior.result->>'outcome'<>'conflict'
    then raise exception 'List conflict unavailable' using errcode='42501'; end if;
  select * into final_row from shoppingapp_sync.list_creation_receipt where owner_id=actor and parent_operation=p_operation and result->>'outcome'<>'rejected';
  if found then return jsonb_build_object('operation_id',p_operation,'final',final_row.result); end if;
  candidate:=shoppingapp_sync.lock_list_creation_candidate(actor,prior.result->'incoming'->>'name');
  return jsonb_build_object('operation_id',p_operation,'incoming',prior.result->'incoming',
    'candidate',shoppingapp_sync.list_creation_candidate_snapshot(candidate));
end;
$$;

create function public.resolve_e4_list_creation_conflict_v2(p_operation uuid,p_conflict uuid,
  p_expected jsonb,p_choice text,p_new_name text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); prior shoppingapp_sync.list_creation_receipt%rowtype;
  parent_row shoppingapp_sync.list_creation_receipt%rowtype; candidate public.shopping_lists%rowtype;
  alternate public.shopping_lists%rowtype; incoming jsonb; fingerprint bytea; outcome_now text;
  same_properties boolean;
begin
  if p_operation is null or p_conflict is null or p_operation=p_conflict
    or p_choice is null or p_choice not in ('keep_existing','apply_incoming','separate','adopt_equivalent','create')
    or (p_choice='separate') is distinct from (p_new_name is not null)
    or (p_new_name is not null and (length(btrim(p_new_name)) not between 1 and 120 or p_new_name !~ '[^[:space:]]'))
  then raise exception 'Invalid list conflict choice' using errcode='22023'; end if;
  perform shoppingapp_sync.lock_list_creation_account(actor);
  p_expected:=nullif(p_expected,'null'::jsonb);
  fingerprint:=sha256(convert_to(jsonb_build_array('list-equivalence-decision-v1',p_conflict,p_expected,p_choice,btrim(p_new_name))::text,'UTF8'));
  select * into prior from shoppingapp_sync.list_creation_receipt where owner_id=actor and operation_id=p_operation;
  if found then
    if prior.payload_digest<>fingerprint or prior.parent_operation is distinct from p_conflict
      then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
    return prior.result;
  end if;
  if exists(select from public.e4_list_create_operations where actor_id=actor and operation_id=p_operation)
    then raise exception 'Operation ID already used' using errcode='22023'; end if;
  select * into parent_row from shoppingapp_sync.list_creation_receipt
    where owner_id=actor and operation_id=p_conflict and parent_operation is null;
  if not found or parent_row.result->>'outcome'<>'conflict'
    then raise exception 'List conflict unavailable' using errcode='42501'; end if;
  if exists(select from shoppingapp_sync.list_creation_receipt where owner_id=actor and parent_operation=p_conflict and result->>'outcome'<>'rejected')
    then raise exception 'List conflict already resolved' using errcode='55000'; end if;
  incoming:=parent_row.result->'incoming';
  candidate:=shoppingapp_sync.lock_list_creation_candidate(actor,incoming->>'name');
  if shoppingapp_sync.list_creation_candidate_snapshot(candidate) is distinct from p_expected
    then return shoppingapp_sync.reject_list_creation_decision(actor,p_operation,p_conflict,fingerprint,candidate,'changed',incoming); end if;
  same_properties:=candidate.kind=incoming->>'kind' and candidate.symbol=incoming->>'symbol';

  if candidate.id is null and p_choice='create' then
    candidate:=shoppingapp_sync.insert_independent_list(actor,incoming->>'name',incoming->>'kind',incoming->>'symbol');
    outcome_now:='created';
  elsif candidate.id is not null and same_properties and p_choice='adopt_equivalent' then
    outcome_now:='equivalent';
  elsif candidate.id is not null and not same_properties and p_choice='keep_existing' then
    outcome_now:='adopted';
  elsif candidate.id is not null and not same_properties and p_choice='apply_incoming' then
    -- Normalized name already matches. Retain the established display name,
    -- ordering and sort preference; update only the two conflicting properties.
    update public.shopping_lists set kind=incoming->>'kind',symbol=incoming->>'symbol',revision=revision+1
      where id=candidate.id and owner_id=actor and deleted_at is null returning * into candidate;
    if not found then raise exception 'List unavailable' using errcode='40001'; end if;
    outcome_now:='adopted';
  elsif candidate.id is not null and not same_properties and p_choice='separate' then
    if shoppingapp_sync.list_equivalence_name(p_new_name)=shoppingapp_sync.list_equivalence_name(incoming->>'name')
      then raise exception 'New list name must be different' using errcode='22023'; end if;
    alternate:=shoppingapp_sync.lock_list_creation_candidate(actor,btrim(p_new_name));
    if alternate.id is not null then
      return shoppingapp_sync.reject_list_creation_decision(actor,p_operation,p_conflict,fingerprint,candidate,'occupied',incoming);
    end if;
    candidate:=shoppingapp_sync.insert_independent_list(actor,btrim(p_new_name),incoming->>'kind',incoming->>'symbol');
    outcome_now:='created';
  else
    raise exception 'Invalid choice for observed list properties' using errcode='22023';
  end if;
  return shoppingapp_sync.record_list_creation(actor,p_operation,p_conflict,fingerprint,candidate,outcome_now,incoming);
end;
$$;

revoke all on function shoppingapp_sync.list_equivalence_name(text),
  shoppingapp_sync.lock_list_creation_candidate(uuid,text),
  shoppingapp_sync.list_creation_candidate_snapshot(public.shopping_lists),
  shoppingapp_sync.lock_list_creation_account(uuid),
  shoppingapp_sync.insert_independent_list(uuid,text,text,text),
  shoppingapp_sync.record_list_creation(uuid,uuid,uuid,bytea,public.shopping_lists,text,jsonb),
  shoppingapp_sync.reject_list_creation_decision(uuid,uuid,uuid,bytea,public.shopping_lists,text,jsonb),
  shoppingapp_sync.guard_list_creation_nonce()
  from public,anon,authenticated,service_role;
revoke all on function public.create_e4_list_equivalent_v2(uuid,text,text,text),
  public.inspect_e4_list_creation_conflict_v2(uuid),
  public.resolve_e4_list_creation_conflict_v2(uuid,uuid,jsonb,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.create_e4_list_equivalent_v2(uuid,text,text,text),
  public.inspect_e4_list_creation_conflict_v2(uuid),
  public.resolve_e4_list_creation_conflict_v2(uuid,uuid,jsonb,text,text) to authenticated;

do $$
declare signature text;
begin
  foreach signature in array array['public.create_e4_list_equivalent_v2(uuid,text,text,text)',
    'public.inspect_e4_list_creation_conflict_v2(uuid)',
    'public.resolve_e4_list_creation_conflict_v2(uuid,uuid,jsonb,text,text)'] loop
    if not has_function_privilege('authenticated',signature,'execute')
      or has_function_privilege('anon',signature,'execute') or has_function_privilege('service_role',signature,'execute')
    then raise exception '059 RPC ACL mismatch: %',signature; end if;
  end loop;
  if has_table_privilege('authenticated','shoppingapp_sync.list_creation_receipt','SELECT')
    or has_table_privilege('authenticated','shoppingapp_sync.list_creation_receipt','INSERT')
    or has_table_privilege('authenticated','shoppingapp_sync.list_creation_receipt','UPDATE')
    or has_table_privilege('authenticated','public.shopping_lists','UPDATE')
  then raise exception '059 table ACL mismatch'; end if;
  perform shoppingapp_sync.assert_v2_catalog(true);
  perform shoppingapp_sync.assert_gc_collector();
end;
$$;
notify pgrst,'reload schema';
commit;
