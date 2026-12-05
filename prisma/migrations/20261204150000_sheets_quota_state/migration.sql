BEGIN;

CREATE TABLE public."SheetsQuotaState" (
    "id" TEXT NOT NULL,
    "readReservations" TIMESTAMPTZ(6)[] NOT NULL
        DEFAULT ARRAY[]::TIMESTAMPTZ[],
    "writeReservations" TIMESTAMPTZ(6)[] NOT NULL
        DEFAULT ARRAY[]::TIMESTAMPTZ[],
    "blockedUntil" TIMESTAMPTZ(6),
    CONSTRAINT "SheetsQuotaState_pkey"
        PRIMARY KEY ("id")
);

ALTER TABLE public."SheetsQuotaState"
    ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.certification_sheets_quota(
    p_operation TEXT,
    p_delay_ms BIGINT DEFAULT 0
)
RETURNS TABLE (
    allowed BOOLEAN,
    retry_at TIMESTAMPTZ,
    remaining INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_key CONSTANT TEXT := 'certification-google-sheets';
    v_limit CONSTANT INTEGER := 40;

    v_state public."SheetsQuotaState"%ROWTYPE;

    v_now TIMESTAMPTZ;
    v_retry TIMESTAMPTZ;

    v_reads TIMESTAMPTZ[];
    v_writes TIMESTAMPTZ[];
    v_used TIMESTAMPTZ[];

BEGIN
    IF p_operation IS NULL
       OR p_operation NOT IN ('read', 'write', 'cooldown')
    THEN
        RAISE EXCEPTION 'Invalid quota operation';
    END IF;

    IF p_operation = 'cooldown'
       AND (
           p_delay_ms IS NULL
           OR p_delay_ms <= 0
           OR p_delay_ms > 1000000000000
       )
    THEN
        RAISE EXCEPTION 'Invalid quota cooldown';
    END IF;

    INSERT INTO public."SheetsQuotaState" ("id")
    VALUES (v_key)
    ON CONFLICT ("id") DO NOTHING;

    SELECT s.*
    INTO STRICT v_state
    FROM public."SheetsQuotaState" AS s
    WHERE s."id" = v_key
    FOR UPDATE;

    -- Read database time after acquiring the lock.
    v_now := clock_timestamp();

    SELECT COALESCE(
        array_agg(t ORDER BY t),
        ARRAY[]::TIMESTAMPTZ[]
    )
    INTO v_reads
    FROM unnest(v_state."readReservations") AS u(t)
    WHERE t > v_now - INTERVAL '60 seconds';

    SELECT COALESCE(
        array_agg(t ORDER BY t),
        ARRAY[]::TIMESTAMPTZ[]
    )
    INTO v_writes
    FROM unnest(v_state."writeReservations") AS u(t)
    WHERE t > v_now - INTERVAL '60 seconds';

    -- A Google quota error pauses both request classes.
    IF p_operation = 'cooldown' THEN

        v_retry := GREATEST(
            COALESCE(v_state."blockedUntil", v_now),
            v_now + make_interval(
                secs => p_delay_ms::DOUBLE PRECISION / 1000
            )
        );

        UPDATE public."SheetsQuotaState"
        SET
            "blockedUntil" = v_retry,
            "readReservations" = v_reads,
            "writeReservations" = v_writes
        WHERE "id" = v_key;

        RETURN QUERY SELECT FALSE, v_retry, 0;
        RETURN;
    END IF;

    -- Shared cooldown applies to every school.
    IF v_state."blockedUntil" IS NOT NULL
       AND v_state."blockedUntil" > v_now
    THEN
        RETURN QUERY
            SELECT FALSE, v_state."blockedUntil", 0;

        RETURN;
    END IF;

    IF p_operation = 'read' THEN
        v_used := v_reads;
    ELSE
        v_used := v_writes;
    END IF;

    -- Sliding 60-second reservation window.
    IF cardinality(v_used) >= v_limit THEN

        v_retry := v_used[1] + INTERVAL '60 seconds';

        RETURN QUERY SELECT FALSE, v_retry, 0;
        RETURN;
    END IF;

    IF p_operation = 'read' THEN
        v_reads := array_append(v_reads, v_now);
    ELSE
        v_writes := array_append(v_writes, v_now);
    END IF;

    UPDATE public."SheetsQuotaState"
    SET
        "readReservations" = v_reads,
        "writeReservations" = v_writes,
        "blockedUntil" = NULL
    WHERE "id" = v_key;

    RETURN QUERY SELECT
        TRUE,
        NULL::TIMESTAMPTZ,
        v_limit - cardinality(v_used) - 1;
END;
$function$;

REVOKE ALL
ON TABLE public."SheetsQuotaState"
FROM PUBLIC;

REVOKE ALL
ON FUNCTION public.certification_sheets_quota(TEXT, BIGINT)
FROM PUBLIC;

-- Prevent access through ordinary Supabase API roles.
DO $permissions$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated']
    LOOP
        IF EXISTS (
            SELECT 1
            FROM pg_roles
            WHERE rolname = v_role
        ) THEN

            EXECUTE format(
                'REVOKE ALL ON TABLE public."SheetsQuotaState" FROM %I',
                v_role
            );

            EXECUTE format(
                'REVOKE ALL ON FUNCTION public.certification_sheets_quota(TEXT, BIGINT) FROM %I',
                v_role
            );

        END IF;
    END LOOP;
END;
$permissions$;

COMMIT;
