-- Keep only 30 days of aggregate call-quality evidence.
create extension if not exists pg_cron with schema pg_catalog;

select cron.unschedule(jobid)
from cron.job
where jobname = 'purge-call-quality-samples';

select cron.schedule(
  'purge-call-quality-samples',
  '17 3 * * *',
  $$delete from private.call_quality_samples where sampled_at < now() - interval '30 days';$$
);
