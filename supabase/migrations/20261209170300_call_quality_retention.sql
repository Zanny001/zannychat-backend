select cron.schedule(
  'purge-call-quality-samples',
  '17 3 * * *',
  $job$delete from private.call_quality_samples where sampled_at < now() - interval '30 days';$job$
);
