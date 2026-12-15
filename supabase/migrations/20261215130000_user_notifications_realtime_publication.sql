-- 20261215130000_user_notifications_realtime_publication.sql
-- Ensures public.user_notifications is included in supabase_realtime so
-- server-side approval and 48h/72h escalation inserts trigger live in-app
-- pop-up toasts (InAppNotificationPopupContainer) immediately.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'user_notifications'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.user_notifications;
  END IF;
END $$;
