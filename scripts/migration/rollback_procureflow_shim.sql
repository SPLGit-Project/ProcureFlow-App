-- rollback_procureflow_shim.sql
-- Safe rollback for the realtime trigger and auth compatibility shim in procureflow_dev / procureflow.
DROP TRIGGER IF EXISTS trg_notify_user_notification ON public.user_notifications;
DROP FUNCTION IF EXISTS public.notify_user_notification_insert();
DROP FUNCTION IF EXISTS auth.role();
DROP FUNCTION IF EXISTS auth.email();
DROP FUNCTION IF EXISTS auth.uid();
DROP FUNCTION IF EXISTS auth.jwt();
DROP SCHEMA IF EXISTS auth;
