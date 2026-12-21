-- 04_realtime_notify_trigger.sql
-- Replaces Supabase Realtime postgres_changes on public.user_notifications
-- with native PostgreSQL LISTEN/NOTIFY consumed by server/realtime.mjs (SSE).

CREATE OR REPLACE FUNCTION public.notify_user_notification_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_notify(
    'procureflow_notifications',
    json_build_object(
      'event', TG_OP,
      'id', NEW.id,
      'user_id', NEW.user_id,
      'title', NEW.title,
      'is_read', NEW.is_read,
      'created_at', NEW.created_at
    )::text
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_user_notification ON public.user_notifications;
CREATE TRIGGER trg_notify_user_notification
  AFTER INSERT OR UPDATE ON public.user_notifications
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_user_notification_insert();
