-- Runs the promo video background job every minute.
-- Before running: replace YOUR-CREWWOS-DOMAIN with your live CrewwOS address
-- (e.g. crewwos.com) and YOUR-PROMO-TICK-SECRET with the PROMO_TICK_SECRET
-- value set in Vercel → Settings → Environment Variables.
-- Safe to run again (it replaces the existing schedule).

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('crewos-promo-tick') where exists (select 1 from cron.job where jobname = 'crewos-promo-tick');

select cron.schedule(
  'crewos-promo-tick',
  '* * * * *',
  $$
  select net.http_post(
    url := 'https://YOUR-CREWWOS-DOMAIN/api/promo/tick?key=YOUR-PROMO-TICK-SECRET',
    headers := jsonb_build_object('Authorization', 'Bearer YOUR-PROMO-TICK-SECRET', 'x-promo-key', 'YOUR-PROMO-TICK-SECRET', 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 5000
  );
  $$
);
