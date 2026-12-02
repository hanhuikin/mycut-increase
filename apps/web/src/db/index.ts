import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { webEnv } from "@/env/web";

/**
 * One pool per process.
 *
 * Next's dev server can evaluate this module more than once (one graph per
 * route bundle), and every evaluation would keep its own idle connections.
 * An idle connection is exactly the one that silently dies when a NAT or
 * firewall forgets the flow, and the next query sent on it hangs until the
 * OS TCP timeout (~19s on Windows).
 */
type DbInstance = {
	client: ReturnType<typeof postgres>;
	db: ReturnType<typeof drizzle>;
};

// The dev server evaluates this module more than once; globalThis is the only
// store shared across those module instances.
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- sole cross-instance store
const dbGlobal = globalThis as { __mycutDb?: DbInstance };

function createDb(): DbInstance {
	const existing = dbGlobal.__mycutDb;
	if (existing) return existing;

	// Pool size is tunable so instance count × pool stays under the
	// database server's max_connections (postgres.js defaults to 10).
	const poolMax = Number.parseInt(process.env.PGPOOL_MAX ?? "", 10);
	const client = postgres(webEnv.DATABASE_URL, {
		max:
			Number.isFinite(poolMax) && poolMax > 0
				? poolMax
				: 10,
		// Fail fast when the database host is unreachable. The default is
		// 30s, and Windows' TCP SYN retry alone burns ~21s — long enough
		// that 5s-polling API routes pile up behind a dead connection and
		// surface as 19s/500s (e.g. session lookup during a DB restart).
		connect_timeout: 5,
		// Recycle sockets before the network/server silently drops them.
		// A dead *idle* socket is only discovered when the next query is
		// sent, and then hangs until the OS TCP timeout (~19s) — the same
		// 19s/500 symptom connect_timeout prevents for new connections.
		idle_timeout: 15,
		// The connection used by the 5s task poll never sits idle long
		// enough for idle_timeout, so recycle it too: a socket must not
		// outlive a silent NAT/firewall state change for hours.
		max_lifetime: 60 * 10,
		// TCP keepalive probes keep the path warm between queries.
		keep_alive: 30,
		// A query that reaches the server must not run forever (lock waits,
		// runaway aggregates); the client-side deadline in auth/guard.ts
		// bounds the socket case, this bounds the server case.
		connection: {
			statement_timeout: 30_000,
		},
	});
	const instance: DbInstance = {
		client,
		db: drizzle(client, { schema }),
	};
	dbGlobal.__mycutDb = instance;
	return instance;
}

export const db = createDb().db;

export * from "./schema";
