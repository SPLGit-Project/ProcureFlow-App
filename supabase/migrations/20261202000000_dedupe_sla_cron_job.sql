-- Remove the duplicate anon-keyed hourly SLA cron job while retaining
-- check-sla-breaches-hourly (service-role authenticated).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'notify-sla-breach-hourly')
     AND EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'check-sla-breaches-hourly') THEN
    PERFORM cron.unschedule('notify-sla-breach-hourly');
  END IF;
END $$;
