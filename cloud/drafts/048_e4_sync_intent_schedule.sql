-- Install only at separately authorised cutover with pg_cron available.
select cron.schedule('shoppingapp-sync-evidence-gc','31 3 * * *',
                     'select shoppingapp_sync.collect()');
