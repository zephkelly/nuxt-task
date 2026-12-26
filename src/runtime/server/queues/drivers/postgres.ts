import type { QueueDriver, StoredPayload } from "./types";

export interface PostgresQueueDriverOptions {
    /**
     * Runs one statement on the app's own connection, and returns its rows or
     * a result with `rows`. If it joins the caller's open transaction, so does
     * a `send()`.
     */
    query: (sql: string, params: unknown[]) => Promise<any>;
    /** The table `postgresQueueSql()` made, such as `job.queue`. */
    table: string;
    /**
     * Channel each send notifies with the queue's name. LISTEN on it and call
     * `wakeQueues(payload)`; without it a job waits for the next poll.
     */
    notifyChannel?: string;
}

const TABLE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
const UNIQUE_VIOLATION = "23505";

function assertTable(table: string): void {
    // It is written into the SQL, where no parameter can stand.
    if (!TABLE.test(table)) {
        throw new Error(`[ nuxt-task ] "${table}" is not a plain table name.`);
    }
}

/**
 * The statements that create the queue's table and indexes, for the app's own
 * migration. The schema must exist. Needs Postgres 13 or later.
 *
 * @param {string} table - Table name, with its schema if it has one
 * @returns {string} SQL
 */
export function postgresQueueSql(table: string): string {
    assertTable(table);
    const name = table.split(".").pop();

    return `CREATE TABLE ${table} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    queue text NOT NULL,
    scope text NOT NULL,
    dedupe_key text,
    payload jsonb,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'dead')),
    attempts integer NOT NULL DEFAULT 0,
    run_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    lease_token uuid,
    lease_until timestamptz,
    last_error text,
    dead_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- One waiting job and one running job per key.
CREATE UNIQUE INDEX ${name}_one_per_key_idx ON ${table} (queue, scope, dedupe_key, state)
    WHERE dedupe_key IS NOT NULL AND state IN ('queued', 'running');

CREATE INDEX ${name}_live_idx ON ${table} (scope, queue, run_at)
    WHERE state IN ('queued', 'running');
`;
}

const ms = (param: string) => `${param}::float8 * interval '1 millisecond'`;

/**
 * Keeps jobs in a Postgres table the app's migration created. It opens no
 * connection: everything goes through the app's `query`.
 *
 * @param {PostgresQueueDriverOptions} options - The app's query, and the table
 * @returns {QueueDriver} The driver
 */
export function createPostgresQueueDriver(
    options: PostgresQueueDriverOptions
): QueueDriver {
    const { table, notifyChannel } = options;
    assertTable(table);

    async function run(sql: string, params: unknown[]): Promise<any[]> {
        const result = await options.query(sql, params);
        return Array.isArray(result) ? result : result?.rows ?? [];
    }

    /** Another job with the key of `alias`, in this state. */
    const sameKey = (alias: string, state: "queued" | "running") => `EXISTS (
        SELECT 1 FROM ${table} other
        WHERE other.queue = ${alias}.queue AND other.scope = ${alias}.scope
          AND other.dedupe_key = ${alias}.dedupe_key AND other.state = '${state}')`;

    const nextInMs = (queue: string, scope: string) => `(
        SELECT (extract(epoch FROM min(w.run_at) - now()) * 1000)::float8 FROM ${table} w
        WHERE w.scope = ${scope} AND w.queue = ${queue}
          AND w.state = 'queued' AND w.run_at > now())`;

    const sendSql = `
WITH sent AS (
    INSERT INTO ${table} AS j (queue, scope, dedupe_key, payload, run_at, expires_at)
    VALUES ($1::text, $2::text, $3::text, $4::jsonb, now() + ${ms("$5")}, now() + ${ms("$6")})
    ON CONFLICT (queue, scope, dedupe_key, state)
        WHERE dedupe_key IS NOT NULL AND state IN ('queued', 'running')
    DO UPDATE SET payload = EXCLUDED.payload, run_at = EXCLUDED.run_at,
        expires_at = EXCLUDED.expires_at, attempts = 0, last_error = NULL
    RETURNING j.id
)
SELECT id${notifyChannel ? ", pg_notify($7::text, $1::text)" : ""} FROM sent`;

    // SKIP LOCKED, so a sender still inside its transaction never holds up the poll.
    const lookSql = `
WITH gone AS (
    DELETE FROM ${table} WHERE id IN (
        SELECT j.id FROM ${table} j
        WHERE j.scope = $1::text AND j.queue = ANY($2::text[])
          AND (j.state = 'queued' OR (j.state = 'running' AND j.lease_until < now()))
          AND (j.expires_at <= now() OR (j.state = 'running' AND ${sameKey("j", "queued")}))
        FOR UPDATE SKIP LOCKED
    )
)
SELECT q.name, ${nextInMs("q.name", "$1::text")} AS next_in_ms, EXISTS (
    SELECT 1 FROM ${table} j
    WHERE j.scope = $1::text AND j.queue = q.name
      AND (j.expires_at IS NULL OR j.expires_at > now())
      AND ((j.state = 'queued' AND j.run_at <= now())
        OR (j.state = 'running' AND j.lease_until < now()))) AS due
FROM unnest($2::text[]) AS q(name)`;

    const claimSql = `
WITH picked AS MATERIALIZED (
    SELECT j.id, (j.state = 'running' AND j.attempts >= $4::int) AS lost
    FROM ${table} j
    WHERE j.queue = $1::text AND j.scope = $2::text
      AND (j.expires_at IS NULL OR j.expires_at > now())
      AND ((j.state = 'queued' AND j.run_at <= now() AND NOT ${sameKey("j", "running")})
        OR (j.state = 'running' AND j.lease_until < now() AND NOT ${sameKey("j", "queued")}))
    ORDER BY j.run_at, j.created_at
    LIMIT $3::int
    FOR UPDATE OF j SKIP LOCKED
), claimed AS (
    UPDATE ${table} j
    SET state = 'running', lease_token = gen_random_uuid(), lease_until = now() + ${ms("$5")},
        attempts = j.attempts + CASE WHEN p.lost THEN 0 ELSE 1 END
    FROM picked p WHERE j.id = p.id
    RETURNING j.id, j.lease_token, j.payload, j.dedupe_key, j.attempts, p.lost, j.run_at, j.created_at
)
SELECT c.*, n.next_in_ms
FROM (SELECT ${nextInMs("$1::text", "$2::text")} AS next_in_ms) n
LEFT JOIN claimed c ON true
ORDER BY c.run_at, c.created_at`;

    const drop = (id: string, token: string) =>
        run(`DELETE FROM ${table} WHERE id = $1::uuid AND lease_token = $2::uuid`, [id, token]);

    return {
        async send({ queue, scope, dedupeKey, payload, delayMs, expiresInMs }) {
            const params: unknown[] = [
                queue, scope, dedupeKey, JSON.stringify(payload), delayMs, expiresInMs,
            ];
            if (notifyChannel) params.push(notifyChannel);

            const [row] = await run(sendSql, params);
            return { id: row.id };
        },

        async cancel({ queue, scope }, dedupeKey) {
            const rows = await run(
                `DELETE FROM ${table} WHERE queue = $1::text AND scope = $2::text
                    AND dedupe_key = $3::text AND state = 'queued' RETURNING id`,
                [queue, scope, dedupeKey]
            );
            return rows.length > 0;
        },

        async look(scope, queues) {
            const rows = await run(lookSql, [scope, queues]);
            const waits = rows
                .map((row) => row.next_in_ms as number | null)
                .filter((wait) => wait !== null);

            return {
                due: rows.filter((row) => row.due).map((row) => row.name as string),
                nextInMs: waits.length > 0 ? Math.min(...waits) : null,
            };
        },

        async claim({ queue, scope, limit, maxAttempts, leaseMs }) {
            const rows = await run(claimSql, [queue, scope, limit, maxAttempts, leaseMs]);

            return {
                // With nothing claimed there is still one row, for next_in_ms.
                jobs: rows.filter((row) => row.id !== null).map((row) => ({
                    id: row.id as string,
                    token: row.lease_token as string,
                    payload: row.payload as StoredPayload | null,
                    dedupeKey: row.dedupe_key as string | null,
                    attempts: row.attempts as number,
                    lost: row.lost as boolean,
                })),
                nextInMs: rows[0]?.next_in_ms ?? null,
            };
        },

        async renew({ id, token }, leaseMs) {
            const rows = await run(
                `UPDATE ${table} SET lease_until = now() + ${ms("$3")}
                 WHERE id = $1::uuid AND lease_token = $2::uuid RETURNING id`,
                [id, token, leaseMs]
            );
            return rows.length > 0;
        },

        async complete({ id, token }) {
            await drop(id, token);
        },

        async dropIfReplaced({ id, token }) {
            const rows = await run(
                `DELETE FROM ${table} j WHERE j.id = $1::uuid AND j.lease_token = $2::uuid
                    AND ${sameKey("j", "queued")} RETURNING j.id`,
                [id, token]
            );
            return rows.length > 0;
        },

        async requeue({ id, token }, { delayMs, countAttempt, lastError }) {
            try {
                await run(
                    `UPDATE ${table}
                     SET state = 'queued', attempts = attempts - $3::int, run_at = now() + ${ms("$4")},
                         lease_token = NULL, lease_until = NULL, last_error = $5::text
                     WHERE id = $1::uuid AND lease_token = $2::uuid`,
                    [id, token, countAttempt ? 0 : 1, delayMs, lastError]
                );
            } catch (error) {
                // A newer job with this key is waiting, so this one is not needed.
                if ((error as { code?: unknown })?.code !== UNIQUE_VIOLATION) throw error;
                await drop(id, token);
            }
        },

        async bury({ id, token }, { lastError, keepPayload }) {
            await run(
                `UPDATE ${table}
                 SET state = 'dead', dead_at = now(), lease_token = NULL, lease_until = NULL,
                     last_error = $3::text, payload = CASE WHEN $4::boolean THEN payload END
                 WHERE id = $1::uuid AND lease_token = $2::uuid`,
                [id, token, lastError, keepPayload]
            );
        },
    };
}
