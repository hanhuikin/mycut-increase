import { sql } from "drizzle-orm";
import {
	text,
	timestamp,
	boolean,
	integer,
	index,
	uniqueIndex,
	jsonb,
	pgSchema,
} from "drizzle-orm/pg-core";
import type { VideoGenMode } from "@/services/ai-video/models";

/**
 * Dedicated schema for this app. The Docker Postgres runs as a non-superuser
 * that cannot CREATE in "public" (PostgreSQL 15+ tightened that default), so
 * the app owns its own schema instead of relying on search_path.
 */
const appSchema = pgSchema("app");

export const users = appSchema.table("users", {
	id: text("id").primaryKey(),

	// todo: implement fully anonymous sign-in for privacy
	// we don't have any auth flows currently so this is fine for now
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: boolean("email_verified").default(false).notNull(),
	image: text("image"),
	role: text("role").default("user").notNull(),
	plan: text("plan").default("free").notNull(),
	banned: boolean("banned").default(false).notNull(),
	banReason: text("ban_reason"),
	banExpires: timestamp("ban_expires"),
	twoFactorEnabled: boolean("two_factor_enabled").default(false).notNull(),
	createdAt: timestamp("created_at")
		.$defaultFn(() => /* @__PURE__ */ new Date())
		.notNull(),
	updatedAt: timestamp("updated_at")
		.$defaultFn(() => /* @__PURE__ */ new Date())
		.notNull(),
}).enableRLS();

export const twoFactors = appSchema.table("two_factors", {
	id: text("id").primaryKey(),
	secret: text("secret").notNull(),
	backupCodes: text("backup_codes").notNull(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	// better-auth 1.7 的 twoFactor 插件新增：备份码是否已核对通过、连续校验
	// 失败次数与锁定截止时间（限制 TOTP 暴力枚举）。
	verified: boolean("verified").default(true),
	failedVerificationCount: integer("failed_verification_count").default(0),
	lockedUntil: timestamp("locked_until"),
}).enableRLS();

export const sessions = appSchema.table("sessions", {
	id: text("id").primaryKey(),
	expiresAt: timestamp("expires_at").notNull(),
	token: text("token").notNull().unique(),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull(),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	// better-auth 1.7 admin 插件记录「谁在模拟登录这个会话」。
	impersonatedBy: text("impersonated_by"),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
}).enableRLS();

export const accounts = appSchema.table("accounts", {
	id: text("id").primaryKey(),
	/** better-auth 1.7 scopes account identity by issuer. */
	issuer: text("issuer").default("").notNull(),
	accountId: text("account_id").notNull(),
	providerId: text("provider_id").notNull(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	idToken: text("id_token"),
	accessTokenExpiresAt: timestamp("access_token_expires_at"),
	refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
	scope: text("scope"),
	password: text("password"),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull(),
}).enableRLS();

export const feedback = appSchema.table("feedback", {
	id: text("id").primaryKey(),
	message: text("message").notNull(),
	createdAt: timestamp("created_at")
		.$defaultFn(() => new Date())
		.notNull(),
});

export const verifications = appSchema.table("verifications", {
	id: text("id").primaryKey(),
	identifier: text("identifier").notNull(),
	value: text("value").notNull(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at").$defaultFn(
		() => /* @__PURE__ */ new Date(),
	),
	updatedAt: timestamp("updated_at").$defaultFn(
		() => /* @__PURE__ */ new Date(),
	),
}).enableRLS();

// ===== 账户系统扩展：模型配置 / 点数账本 / 兑换码 / 审计 =====

export const aiModels = appSchema.table("ai_models", {
	id: text("id").primaryKey(),
	label: text("label").notNull(),
	kind: text("kind").notNull(), // video | tool | audio | local
	/** Generation modes this model serves; empty for tool/audio/local. */
	modes: jsonb("modes")
		.$type<VideoGenMode[]>()
		.default(sql`'[]'::jsonb`)
		.notNull(),
	supportsAudio: boolean("supports_audio").default(false).notNull(),
	/**
	 * Whether image-to-video accepts a locally picked start frame. Some
	 * gateways reject every non-http(s) image_url ("invalid or unsafe URL" —
	 * data: URIs and bare base64 alike), so a frame picked in the editor
	 * cannot run there; the AI panel hides such models in i2v mode instead of
	 * failing after submit.
	 */
	startImagePolicy: text("start_image_policy")
		.$type<"any" | "public-url-only">()
		.default("any")
		.notNull(),
	maxDuration: integer("max_duration").default(15).notNull(),
	/** Points per second for 720p; null for per-call billing. */
	pricePerSecond720: integer("price_per_second_720"),
	pricePerSecond1080: integer("price_per_second_1080"),
	/** Points per call for tool/audio models; null for per-second billing. */
	pricePerCall: integer("price_per_call"),
	/** Optional locale keys; falls back to `label` when unset or unknown. */
	labelKey: text("label_key"),
	descriptionKey: text("description_key"),
	dailyLimit: integer("daily_limit"),
	enabled: boolean("enabled").default(true).notNull(),
	requiresPro: boolean("requires_pro").default(false).notNull(),
	sortOrder: integer("sort_order").default(0).notNull(),
	updatedAt: timestamp("updated_at")
		.$defaultFn(() => new Date())
		.notNull(),
}).enableRLS();

export type TAiModel = typeof aiModels.$inferSelect;

/** System model id → the name this channel calls that model upstream. */
export type ChannelModels = Record<string, string>;

/**
 * A configured provider account: a protocol plus its connection details and the
 * models it serves.
 *
 * Several channels of the same protocol are normal — that is what lets a relay,
 * a mirror and the vendor itself coexist, each mapping the same system model to
 * whatever name it uses upstream. A request for a model goes to the enabled
 * channels that map it, lowest `priority` first.
 */
export const channels = appSchema.table(
	"channels",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		/** Protocol id, e.g. "fal-queue" or "atlas". */
		protocol: text("protocol").notNull(),
		/** Blank means the protocol's built-in host. */
		baseUrl: text("base_url").default("").notNull(),
		/** Blank means no key yet — such a channel is skipped when routing. */
		apiKeyEnc: text("api_key_enc").default("").notNull(),
		apiKeySuffix: text("api_key_suffix").default("").notNull(),
		/** Which models this channel serves, and under what upstream name. */
		models: jsonb("models")
			.$type<ChannelModels>()
			.default(sql`'{}'::jsonb`)
			.notNull(),
		/** Lower runs first when several channels serve the same model. */
		priority: integer("priority").default(0).notNull(),
		enabled: boolean("enabled").default(true).notNull(),
		createdBy: text("created_by").default("").notNull(),
		updatedBy: text("updated_by").default("").notNull(),
		createdAt: timestamp("created_at")
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: timestamp("updated_at")
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => [
		index("channels_enabled_priority_idx").on(table.enabled, table.priority),
	],
).enableRLS();

/**
 * One AI video generation, persisted so its status survives panel switches,
 * page reloads and re-logins. Submitted once per channel attempt: a channel
 * fallback replaces the row's channel/job/ref in place (the abandoned
 * attempt's freeze was refunded when it failed).
 */
export const generationTasks = appSchema.table(
	"generation_tasks",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		/** Same batch → shots of one storyboard run; null for single tasks. */
		batchId: text("batch_id"),
		batchIndex: integer("batch_index"),
		modelId: text("model_id").notNull(),
		prompt: text("prompt").default("").notNull(),
		/**
		 * Generation parameters — never video data or full-size images.
		 * Video: mode/duration/resolution/aspect/audio.
		 * Image: the same keys plus size/count/references (mode tells them apart).
		 *
		 * `imageThumbnails` are small (≤1024px WebP) preview renditions the
		 * browser uploads after importing the results, so the task detail can
		 * still show the pictures when the local asset mapping is gone. They
		 * are detail-only: list responses strip them to keep polling small.
		 */
		params: jsonb("params")
			.$type<{
				mode:
					| "text-to-video"
					| "image-to-video"
					| "text-to-image"
					| "image-to-image";
				duration: number | "auto";
				resolution: string;
				aspect: string | null;
				audio: boolean;
				/** Image tasks: request size "WxH". */
				size?: string;
				/** Image tasks: images produced in this call. */
				count?: number;
				/** Image tasks: reference images supplied (0 for text-to-image). */
				references?: number;
				/** Image tasks: data-URL previews, detail view only. */
				imageThumbnails?: string[];
			}>()
			.default(sql`'{}'::jsonb`)
			.notNull(),
		/** submitting → queued → generating → succeeded | failed | canceled */
		status: text("status").default("submitting").notNull(),
		/** The attempt this row currently points at. */
		channelId: text("channel_id"),
		protocol: text("protocol"),
		upstreamJobId: text("upstream_job_id"),
		refId: text("ref_id"),
		/** Channel ids this task already tried and gave up on. */
		excludedChannels: jsonb("excluded_channels")
			.$type<string[]>()
			.default(sql`'[]'::jsonb`)
			.notNull(),
		/** Has a start frame → poll failures must not fall back (silent drop). */
		hasStartImage: boolean("has_start_image").default(false).notNull(),
		videoUrl: text("video_url"),
		errorSummary: text("error_summary"),
		/** [{channel,message,at}] — per-attempt failure records for the drawer. */
		errorDetails: jsonb("error_details")
			.$type<Array<{ channel: string; message: string; at: string }>>()
			.default(sql`'[]'::jsonb`)
			.notNull(),
		/**
		 * Upstream-reported token usage when the vendor provides one
		 * {promptTokens,completionTokens,totalTokens}; null for vendors that
		 * don't report usage (most media endpoints).
		 */
		usage: jsonb("usage")
			.$type<{
				promptTokens?: number;
				completionTokens?: number;
				totalTokens?: number;
			} | null>()
			.default(sql`null`),
		pointsFrozen: integer("points_frozen").default(0).notNull(),
		pointsSettled: integer("points_settled"),
		createdAt: timestamp("created_at")
			.$defaultFn(() => new Date())
			.notNull(),
		startedAt: timestamp("started_at"),
		finishedAt: timestamp("finished_at"),
		updatedAt: timestamp("updated_at")
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => [
		index("generation_tasks_user_idx").on(table.userId, table.createdAt),
		index("generation_tasks_status_idx").on(table.status),
		index("generation_tasks_batch_idx").on(table.batchId),
	],
).enableRLS();

export type TGenerationTask = typeof generationTasks.$inferSelect;

/**
 * Append-only credit ledger. The balance is always
 * sum(amount); every row snapshots balanceAfter so the books can be replayed.
 * (kind, refId) is the idempotency key: the same freeze/settle/refund can
 * never be written twice.
 */
export const creditLedger = appSchema.table(
	"credit_ledger",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		amount: integer("amount").notNull(),
		balanceAfter: integer("balance_after").notNull(),
		kind: text("kind").notNull(), // grant | redeem | freeze | settle | refund | adjust
		refId: text("ref_id"),
		/**
		 * Which model the generation used. Null for top-ups and for rows written
		 * before per-model attribution existed — those bucket as "unattributed".
		 */
		modelId: text("model_id"),
		/** Seconds of video submitted, recorded on the freeze row of a job. */
		seconds: integer("seconds"),
		/**
		 * Upstream-reported token usage, written onto the freeze row once the
		 * vendor reports it (usage attribution reads freeze rows — pricePerCall
		 * models settle with a zero-value marker row). Null when unreported.
		 */
		tokens: integer("tokens"),
		note: text("note").default("").notNull(),
		actorId: text("actor_id"),
		createdAt: timestamp("created_at")
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => [
		index("credit_ledger_user_idx").on(table.userId, table.createdAt),
		index("credit_ledger_created_idx").on(table.createdAt),
		uniqueIndex("credit_ledger_idem_idx").on(table.kind, table.refId),
	],
).enableRLS();

export const redeemCodes = appSchema.table("redeem_codes", {
	code: text("code").primaryKey(),
	credits: integer("credits").notNull(),
	batchId: text("batch_id").notNull(),
	redeemedBy: text("redeemed_by").references(() => users.id, {
		onDelete: "set null",
	}),
	redeemedAt: timestamp("redeemed_at"),
	createdAt: timestamp("created_at")
		.$defaultFn(() => new Date())
		.notNull(),
}).enableRLS();

/** Per-user exceptions on Pro-gated models, granted by an admin. */
export const userModelGrants = appSchema.table("user_model_grants", {
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	modelId: text("model_id")
		.notNull()
		.references(() => aiModels.id, { onDelete: "cascade" }),
	grantedBy: text("granted_by"),
	createdAt: timestamp("created_at")
		.$defaultFn(() => new Date())
		.notNull(),
}).enableRLS();

export const auditLog = appSchema.table(
	"audit_log",
	{
		id: text("id").primaryKey(),
		actorId: text("actor_id"),
		actorEmail: text("actor_email").default("").notNull(),
		action: text("action").notNull(), // elevate | ban | unban | set_role | set_plan | adjust_credits | model_create | model_update | channel_create | channel_update | channel_delete | redeem_batch
		target: text("target").default("").notNull(),
		detail: text("detail").default("").notNull(),
		ip: text("ip").default("").notNull(),
		createdAt: timestamp("created_at")
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => [index("audit_log_created_idx").on(table.createdAt)],
).enableRLS();
