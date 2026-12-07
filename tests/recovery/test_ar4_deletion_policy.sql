-- Exact post-065 compatibility/negative acceptance. Never run on managed data.
begin;
insert into auth.users(id,email,email_confirmed_at) values
 ('66000000-0000-4000-8000-000000000001','ar4-old@example.test',now()),
 ('66000000-0000-4000-8000-000000000002','ar4-other@example.test',now());
insert into auth.sessions(id,user_id) values
 ('66000000-0000-4000-8000-000000000011','66000000-0000-4000-8000-000000000001');
insert into public.shopping_lists(id,owner_id,name) values
 ('66000000-0000-4000-8000-000000000021','66000000-0000-4000-8000-000000000001','AR4 old list'),
 ('66000000-0000-4000-8000-000000000022','66000000-0000-4000-8000-000000000002','AR4 other list');

do $$
declare
 a constant uuid:='66000000-0000-4000-8000-000000000001';
 b constant uuid:='66000000-0000-4000-8000-000000000002';
 sid constant uuid:='66000000-0000-4000-8000-000000000011';
 device uuid:=gen_random_uuid();
 proof uuid:=gen_random_uuid();
 challenge uuid;
 code_value text;
 lease uuid:=gen_random_uuid();
 next_lease uuid:=gen_random_uuid();
 independent_mail uuid:=gen_random_uuid();
 claimed jsonb;
 old_mail uuid:=gen_random_uuid();
 new_account uuid:=gen_random_uuid();
begin
 perform set_config('request.jwt.claim.sub',a::text,true);
 perform set_config('request.jwt.claims',jsonb_build_object('sub',a,'session_id',sid)::text,true);
 if not public.register_account_deletion_installation(a,device,proof)
   or public.register_account_deletion_installation(b,device,proof)
 then raise exception 'Installation scope'; end if;
 if public.account_deletion_installation_status(a,device,proof)<>'active'
   or public.account_deletion_installation_status(b,device,proof)<>'unconfirmed'
   or public.acknowledge_account_deletion_installation(a,device,proof)
   or public.acknowledge_account_deletion_installation(b,device,proof)
 then raise exception 'Active proof scope or premature acknowledgment'; end if;

 -- Old client requests reminders; still receive the same six-digit code,
 -- rate limit, session binding and confirmation, with no reminder state.
 challenge:=(public.request_account_deletion(true)->>'id')::uuid;
 select code into code_value from shoppingapp_deletion.mail where id=challenge;
 if code_value is null or code_value !~ '^[0-9]{6}$'
   or (select remind from shoppingapp_deletion.challenges where account_id=a)
   or public.request_account_deletion(true)->>'status'<>'wait'
 then raise exception 'Old-client challenge compatibility'; end if;
 -- The worker leases a global batch, not a single account or an ordered
 -- JSON array. The earlier recovery rehearsal also leaves a live code.
 -- Explicitly exercise a second account here even on a fresh isolated DB.
 insert into shoppingapp_deletion.mail(id,account_id,kind,email,code,available_at,expires_at)
   values(independent_mail,b,'code','ar4-other@example.test','654321',
     now()-interval '1 minute',now()+interval '10 minutes');
 claimed:=public.claim_account_deletion_mail(lease);
 if not exists(select from jsonb_array_elements(claimed) job
   where job->>'id'=challenge::text and job->>'kind'='code' and job->>'code'=code_value
     and job->>'email'='ar4-old@example.test')
   or not exists(select from jsonb_array_elements(claimed) job
   where job->>'id'=independent_mail::text and job->>'kind'='code' and job->>'code'='654321'
     and job->>'email'='ar4-other@example.test')
   or exists(select from jsonb_array_elements(claimed) job where job->>'kind' is distinct from 'code')
   or (select count(*) from shoppingapp_deletion.mail
     where id in (challenge,independent_mail) and lease_id=lease and available_at=now()+interval '1 minute')<>2
 then raise exception 'Deletion code batch membership or lease failed'; end if;
 if public.confirm_account_deletion(challenge,case when code_value='000000' then '000001' else '000000' end)<>'invalid'
   or public.account_deletion_installation_status(a,device,proof)<>'active'
 then raise exception 'Invalid code changed account status'; end if;
 if public.confirm_account_deletion(challenge,code_value)<>'deleted'
   or public.confirm_account_deletion(challenge,code_value)<>'deleted'
 then raise exception 'Deletion confirm/replay'; end if;
 if exists(select from auth.sessions where user_id=a)
   or exists(select from shoppingapp_deletion.reminders where account_id=a)
 then raise exception 'Revocation or reminder disabled'; end if;
 perform set_config('request.path','/rpc/pull_e4_account_changes_v2',true);
 begin
   perform shoppingapp_deletion.api_guard();
   raise exception 'Old token admitted';
 exception when insufficient_privilege then null;
 end;
 if public.account_deletion_installation_status(a,device,proof)<>'deleted'
   or public.acknowledge_account_deletion_installation(a,device,gen_random_uuid())
   or not public.acknowledge_account_deletion_installation(a,device,proof)
 then raise exception 'Protected legacy acknowledgment'; end if;
 if exists(select from shoppingapp_deletion.devices where account_id=a and acknowledged_at is not null)
 then raise exception 'Legacy acknowledgment wrote tracking'; end if;

 -- An old pending record / leased reminder from a restored snapshot must
 -- not be claimable, reservable or retryable, even before the worker sweep.
 insert into shoppingapp_deletion.reminders(account_id,email,mail_id) values(a,'ar4-old@example.test',old_mail);
 insert into shoppingapp_deletion.mail(id,account_id,kind,email,expires_at,lease_id)
   values(old_mail,a,'reminder','ar4-old@example.test',now()+interval '1 hour',lease);
 claimed:=public.claim_account_deletion_mail(next_lease);
 if exists(select from jsonb_array_elements(claimed) job
   where job->>'kind' is distinct from 'code'
     or job->>'id' in (old_mail::text,challenge::text,independent_mail::text))
   or public.reserve_account_deletion_reminder(old_mail,lease)
   or (select lease_id from shoppingapp_deletion.mail where id=independent_mail) is distinct from lease
 then raise exception 'Reminder or already leased code was claimable'; end if;
 perform public.retry_rejected_account_deletion_reminder(old_mail,lease);
 -- Cleanup is still restartable: an injected list failure cannot lift the
 -- separately persisted revocation, then a later worker removes only A.
 create function pg_temp.ar4_stop_cleanup() returns trigger language plpgsql as $stop$
 begin
   if old.id='66000000-0000-4000-8000-000000000021' then raise exception 'Injected AR-4 failure'; end if;
   return old;
 end;
 $stop$;
 create trigger ar4_stop_cleanup before delete on public.shopping_lists
   for each row execute function pg_temp.ar4_stop_cleanup();
 perform public.process_account_deletions();
 if (select completed_at from shoppingapp_deletion.tombstones where account_id=a) is not null
   or public.account_deletion_installation_status(a,device,proof)<>'deleted'
 then raise exception 'Failed cleanup lost its protective tombstone'; end if;
 drop trigger ar4_stop_cleanup on public.shopping_lists;
 update shoppingapp_deletion.tombstones set retry_at=now() where account_id=a;
 perform public.process_account_deletions();
 if exists(select from shoppingapp_deletion.reminders where account_id=a)
   or exists(select from shoppingapp_deletion.mail where kind='reminder')
   or exists(select from auth.users where id=a)
   or exists(select from public.shopping_lists where owner_id=a)
   or not exists(select from public.shopping_lists where owner_id=b)
   or not exists(select from auth.users where id=b)
   or not exists(select from shoppingapp_deletion.mail
     where id=independent_mail and account_id=b and kind='code' and code='654321' and lease_id=lease)
 then raise exception 'Cleanup or unrelated account isolation'; end if;
 begin
   insert into auth.users(id,email) values(new_account,'AR4-OLD@example.test');
   raise exception '24h registration cooldown bypassed';
 exception when check_violation then null;
 end;
 update shoppingapp_deletion.tombstones set completed_at=now()-interval '100 days', review_at=now()-interval '10 days'
   where account_id=a;
 perform public.process_account_deletions();
 insert into auth.users(id,email) values(new_account,'ar4-old@example.test');
 if public.account_deletion_installation_status(a,device,proof)<>'deleted'
   or public.account_deletion_installation_status(new_account,device,proof)<>'unconfirmed'
   or not public.acknowledge_account_deletion_installation(a,device,proof)
   or exists(select from shoppingapp_deletion.devices where account_id=a and acknowledged_at is not null)
   or exists(select from shoppingapp_deletion.tombstones where account_id=a and email_key is not null)
 then raise exception 'Late proof or UUID/cooldown isolation'; end if;
end $$;

do $$ begin
 if has_function_privilege('authenticated','public.account_deletion_installation_status(uuid,uuid,uuid)','EXECUTE')
   or not has_function_privilege('anon','public.account_deletion_installation_status(uuid,uuid,uuid)','EXECUTE')
   or has_function_privilege('authenticated','public.acknowledge_account_deletion_installation(uuid,uuid,uuid)','EXECUTE')
   or has_function_privilege('anon','public.request_account_deletion(boolean)','EXECUTE')
   or has_function_privilege('anon','public.reserve_account_deletion_reminder(uuid,uuid)','EXECUTE')
   or has_function_privilege('authenticated','public.claim_account_deletion_mail(uuid)','EXECUTE')
   or has_table_privilege('service_role','shoppingapp_deletion.devices','SELECT')
 then raise exception 'Unexpected deletion permissions'; end if;
end $$;
select shoppingapp_sync.assert_sc_write_surface();
rollback;
