import { cookies, headers } from "next/headers";
import { createHmac, timingSafeEqual } from "node:crypto";
import { auth } from "@/auth/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { setRequestUser } from "@/services/logging/request-context";
import { logger } from "@/services/logging/logger";
import { webEnv } from "@/env/web";

export interface SessionUser {
	id: string;
	name: string;
	email: string;
	role: "user" | "admin";
	plan: "free" | "pro";
	twoFactorEnabled: boolean;
}

export const ADMIN_GATE_COOKIE = "mc_admin_gate";
export const ADMIN_GATE_TTL_MS = 30 * 60 * 1000;

/**
 * A session lookup must never hold an API request for the OS TCP timeout
 * (~19s) when a dead pool connection goes unnoticed. Bound each attempt and
 * retry once: reads are safe to repeat, and the retry lands on a new socket.
 */
const SESSION_LOOKUP_TIMEOUT_MS = 8_000;
const SESSION_LOOKUP_ATTEMPTS = 2;

function withTimeout<T>({
	promise,
	timeoutMs,
}: {
	promise: Promise<T>;
	timeoutMs: number;
}): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`session lookup timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/** Better-auth session + our db row, resolved to the fields the UI needs. */
async function loadSessionUser(): Promise<SessionUser | null> {
	const headerList = await headers();
	const authSession = await auth.api.getSession({ headers: headerList });
	if (!authSession?.user) {
		return null;
	}
	const rows = await db
		.select({
			id: users.id,
			name: users.name,
			email: users.email,
			role: users.role,
			plan: users.plan,
			banned: users.banned,
			twoFactorEnabled: users.twoFactorEnabled,
		})
		.from(users)
		.where(eq(users.id, authSession.user.id))
		.limit(1);
	const row = rows[0];
	if (!row || row.banned) {
		return null;
	}
	// The access log line for this request gains user_id — every guarded
	// handler resolves its session here, so handlers stay wrapper-only.
	setRequestUser({ userId: row.id });
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		role: row.role === "admin" ? "admin" : "user",
		plan: row.plan === "pro" ? "pro" : "free",
		twoFactorEnabled: row.twoFactorEnabled,
	};
}

/** Session lookup with a deadline and one retry on a fresh connection. */
export async function getSessionUser(): Promise<SessionUser | null> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= SESSION_LOOKUP_ATTEMPTS; attempt++) {
		try {
			return await withTimeout({
				promise: loadSessionUser(),
				timeoutMs: SESSION_LOOKUP_TIMEOUT_MS,
			});
		} catch (error) {
			lastError = error;
			if (attempt < SESSION_LOOKUP_ATTEMPTS) {
				logger.warn("session lookup failed; retrying", {
					error,
					attempt,
				});
			}
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("session lookup failed");
}

function gateSignature({ expiryMs }: { expiryMs: number }): string {
	return createHmac("sha256", webEnv.BETTER_AUTH_SECRET)
		.update(`mc-admin-gate:${expiryMs}`)
		.digest("hex");
}

/** Issue the 30-minute elevated-admin cookie. */
export async function issueAdminGate(): Promise<void> {
	const expiryMs = Date.now() + ADMIN_GATE_TTL_MS;
	const store = await cookies();
	store.set(ADMIN_GATE_COOKIE, `${expiryMs}.${gateSignature({ expiryMs })}`, {
		httpOnly: true,
		sameSite: "lax",
		path: "/",
		maxAge: ADMIN_GATE_TTL_MS / 1000,
		// Secure only when the request itself is HTTPS. Marking it secure on a
		// plain-HTTP deployment made browsers drop the cookie server-side had
		// already "set" — elevate returned 200, the countdown ticked, yet every
		// API kept answering 428: verification that never takes effect.
		secure:
				(await headers()).get("x-forwarded-proto") === "https" ||
				new URL(process.env.BETTER_AUTH_URL ?? "http://localhost").protocol ===
					"https:",
	});
}

/** True when the request carries a valid, unexpired elevated-admin cookie. */
export async function hasAdminGate(): Promise<boolean> {
	const store = await cookies();
	const raw = store.get(ADMIN_GATE_COOKIE)?.value;
	if (!raw) {
		return false;
	}
	const [expiryRaw, signature] = raw.split(".");
	const expiryMs = Number(expiryRaw);
	if (!Number.isFinite(expiryMs) || expiryMs < Date.now() || !signature) {
		return false;
	}
	const expected = Buffer.from(gateSignature({ expiryMs }), "hex");
	const provided = Buffer.from(signature, "hex");
	return (
		expected.length === provided.length && timingSafeEqual(expected, provided)
	);
}

/**
 * The elevated gate is a second factor on top of the admin role: the role is
 * checked on every admin API call, the gate bounds it in time (30 min) and is
 * issued only after a password (+ TOTP) re-verification.
 */
export async function requireElevatedAdmin(): Promise<
	{ ok: true; user: SessionUser } | { ok: false; status: number }
> {
	const user = await getSessionUser();
	if (!user) {
		return { ok: false, status: 401 };
	}
	if (user.role !== "admin") {
		return { ok: false, status: 403 };
	}
	if (!(await hasAdminGate())) {
		return { ok: false, status: 428 }; // Precondition Required: elevate first
	}
	return { ok: true, user };
}
