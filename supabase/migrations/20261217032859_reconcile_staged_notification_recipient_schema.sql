-- The notification feed and staged writers use public.users profile IDs.
-- Some installations still have the original Auth-ID FK from 20260504092157.
-- Match the production schema without rewriting historical notification rows.
DO $migration$
DECLARE
    legacy_constraint name;
BEGIN
    FOR legacy_constraint IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint AS c
        JOIN pg_catalog.pg_attribute AS recipient
          ON recipient.attrelid = c.conrelid AND recipient.attname = 'user_id'
        JOIN pg_catalog.pg_attribute AS identity
          ON identity.attrelid = c.confrelid AND identity.attname = 'id'
        WHERE c.conrelid = 'public.user_notifications'::regclass
          AND c.confrelid = 'auth.users'::regclass
          AND c.contype = 'f' AND c.confdeltype = 'c'
          AND c.conkey = ARRAY[recipient.attnum] AND c.confkey = ARRAY[identity.attnum]
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE public.user_notifications DROP CONSTRAINT %I', legacy_constraint
        );
    END LOOP;
END;
$migration$;
