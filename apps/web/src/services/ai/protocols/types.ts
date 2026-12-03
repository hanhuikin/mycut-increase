/**
 * Protocols: how to talk to one vendor *shape*.
 *
 * A protocol is pure wire logic — it never touches the database. The caller
 * (the channel router) resolves the base URL, API key and upstream model name
 * and hands them in. Channels are configured instances of a protocol.
 *
 * Most vendors share a shape (base URL + bearer token + submit path + poll
 * path + a status field), so `defineJsonProtocol` describes those
 * declaratively: supporting a new same-shape vendor is a description, not code.
 * Vendors with a genuinely different shape (Volcano Ark's content array, fal's
 * `Key` auth and multi-shape result extraction) get a hand-written protocol.
 */

export type Resolution = "480p" | "720p" | "1080p";
/**
 * `asr` is speech-to-text: a synchronous audio→text call, distinct from
 * `audio` (music generation), which is an async job returning a URL.
 */
export type JobFamily = "video" | "image" | "audio" | "asr" | "llm";

export const JOB_FAMILIES: JobFamily[] = [
	"video",
	"image",
	"audio",
	"asr",
	"llm",
];

export function isJobFamily(value: unknown): value is JobFamily {
	return (
		value === "video" ||
		value === "image" ||
		value === "audio" ||
		value === "asr" ||
		value === "llm"
	);
}

/** A job to run, with everything already resolved by the channel router. */
export interface JobInput {
	/** Upstream model name — the channel's mapping for this model. */
	model: string;
	family: JobFamily;
	apiKey: string;
	/** Channel base URL, or the protocol's default when the channel is blank. */
	baseUrl: string;
	prompt?: string;
	duration?: number | "auto";
	resolution?: Resolution;
	aspectRatio?: string;
	generateAudio?: boolean;
	/** Start frame for image-to-video. Only some protocols honour it. */
	imageUrl?: string;
	/** Verbatim body for jobs a protocol doesn't build itself (image/audio). */
	body?: Record<string, unknown>;
}

/** What a later poll needs. Holds no secrets; the server re-resolves those. */
export interface JobHandle {
	protocol: string;
	/** The channel this job was submitted through. */
	channelId: string;
	/** System model id — used to re-validate the channel on poll. */
	modelId: string;
	jobId: string;
	/** Upstream model name; server-internal. */
	model: string;
	baseUrl: string;
	family: JobFamily;
}

/** A protocol's submit only reports the job id; the route composes the handle. */
export interface SubmitResult {
	jobId: string;
}

/** Injected per call so the handle itself never carries a secret. */
export interface PollCredentials {
	apiKey: string;
}

/** What a list-models call needs; the channel router resolves the key. */
export interface ListModelsInput {
	apiKey: string;
	baseUrl: string;
}

/** A synchronous image-generation request; the whole job resolves in one call. */
export interface GenerateImageInput {
	apiKey: string;
	baseUrl: string;
	/** Upstream model name — the channel's mapping for this model. */
	model: string;
	prompt: string;
	/** e.g. "1024x1024", "1536x1024" — provider-dependent. */
	size: string;
	/** Number of images to produce. */
	count: number;
	/**
	 * Reference images (data: URLs or https links) for image-to-image.
	 * Empty/absent = plain text-to-image; upstreams without reference
	 * support ignore them.
	 */
	images?: string[];
}

/** A finished synchronous image job: JPEG dataURLs, one per requested image. */
export interface GenerateImageResult {
	dataUrls: string[];
}

/** One timestamped line of a cloud transcription, in seconds. */
export interface TranscribeSegment {
	text: string;
	start: number;
	end: number;
}

/** A synchronous speech-to-text request; the whole job resolves in one call. */
export interface TranscribeInput {
	/** Upstream model name — the channel's mapping for this model. */
	model: string;
	apiKey: string;
	baseUrl: string;
	/**
	 * Audio bytes. Callers send 16 kHz mono 16-bit PCM in a WAV container,
	 * which every compatible ASR endpoint accepts and keeps the client simple.
	 */
	audio: Uint8Array;
	/** Audio length in seconds (needed when a vendor returns text only). */
	durationSeconds: number;
	sampleRate: number;
	/** BCP-47-ish language hint ("zh", "en", …); absent means auto-detect. */
	language?: string;
}

export interface TranscribeResult {
	text: string;
	segments: TranscribeSegment[];
	/** The language the vendor detected/reports, when it reports one. */
	language?: string;
}

/** One OpenAI-style chat message. */
export interface ChatMessage {
	role: "system" | "user";
	content: string;
}

/** A streaming chat-completion request; text arrives through `onDelta`. */
export interface ChatStreamInput {
	/** Upstream model name — the channel's mapping for this model. */
	model: string;
	apiKey: string;
	baseUrl: string;
	messages: ChatMessage[];
	/** Abort with the caller (client disconnects cancel the upstream call). */
	signal?: AbortSignal;
	onDelta: (delta: string) => void;
}

/** Upstream-reported consumption for one finished job, when the vendor gives it. */
export interface UsageStats {
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
}

/**
 * Normalise a vendor `usage` object (snake_case or camelCase, partial) into
 * UsageStats; null when the payload carries nothing usable.
 */
export function parseUsage(source: unknown): UsageStats | null {
	if (!source || typeof source !== "object") return null;
	const record = source as Record<string, unknown>;
	const num = (value: unknown): number | undefined => {
		const parsed = typeof value === "string" ? Number(value) : value;
		return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0
			? Math.round(parsed)
			: undefined;
	};
	const usage: UsageStats = {
		promptTokens:
			num(record.prompt_tokens) ?? num(record.promptTokens) ?? num(record.input_tokens),
		completionTokens:
			num(record.completion_tokens) ??
			num(record.completionTokens) ??
			num(record.output_tokens),
		totalTokens: num(record.total_tokens) ?? num(record.totalTokens),
	};
	if (
		usage.totalTokens === undefined &&
		usage.promptTokens !== undefined &&
		usage.completionTokens !== undefined
	) {
		usage.totalTokens = usage.promptTokens + usage.completionTokens;
	}
	if (
		usage.promptTokens === undefined &&
		usage.completionTokens === undefined &&
		usage.totalTokens === undefined
	) {
		return null;
	}
	return usage;
}

export type JobState =
	| { state: "pending" }
	| { state: "done"; url: string; usage?: UsageStats | null }
	| { state: "failed"; error: string };

export interface Protocol {
	readonly id: string;
	/** Shown as the channel's type in the admin panel. */
	readonly label: string;
	/** Job families this protocol can produce. */
	readonly families: JobFamily[];
	/** Whether a start frame can be honoured (image-to-video). */
	readonly supportsImageInput: boolean;
	readonly defaultBaseUrl: string;
	submit(input: JobInput): Promise<SubmitResult>;
	poll(handle: JobHandle, credentials: PollCredentials): Promise<JobState>;
	/**
	 * Upstream model names this vendor offers. Doubles as the connectivity
	 * probe: a successful call proves the endpoint + key work. Absent when
	 * the vendor has no model-list endpoint — such channels can't be probed.
	 */
	listModels?(input: ListModelsInput): Promise<string[]>;
	/**
	 * Synchronous image generation — the entire job resolves in one call.
	 * Only synchronous vendors implement this; the async submit/poll pair
	 * remains the default shape.
	 */
	generateImage?(input: GenerateImageInput): Promise<GenerateImageResult>;
	/**
	 * Synchronous speech-to-text. Only vendors that expose an OpenAI-style
	 * transcription endpoint implement it.
	 */
	transcribe?(input: TranscribeInput): Promise<TranscribeResult>;
	/**
	 * Streaming OpenAI-style chat completion. Vendors with a
	 * `/chat/completions` endpoint implement it; deltas arrive through
	 * `onDelta` and the resolved value is the full concatenated text.
	 */
	chatStream?(input: ChatStreamInput): Promise<{ text: string }>;
}

/** Strip trailing slashes so paths concatenate cleanly. */
export function trimBase(baseUrl: string): string {
	// (?<!\/) pins the run start so backtracking can't rescan it (Sonar S8786).
	return baseUrl.trim().replace(/(?<!\/)\/+$/, "");
}

export async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

/**
 * Walk a path into a JSON payload. Numeric segments index arrays, so
 * `["data","outputs",0]` reaches the first output URL.
 */
export function pickPath(
	source: unknown,
	path: Array<string | number>,
): unknown {
	let current: unknown = source;
	for (const key of path) {
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string | number, unknown>)[key];
	}
	return current;
}

/** First non-empty string among the candidate paths, or undefined. */
export function pickFirstString(
	source: unknown,
	paths: Array<Array<string | number>>,
): string | undefined {
	for (const path of paths) {
		const value = pickPath(source, path);
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

/** First defined value among the candidate paths. */
export function pickFirst(
	source: unknown,
	paths: Array<Array<string | number>>,
): unknown {
	for (const path of paths) {
		const value = pickPath(source, path);
		if (value !== undefined) return value;
	}
	return undefined;
}
