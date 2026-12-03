import {
	type ChatStreamInput,
	type GenerateImageInput,
	type GenerateImageResult,
	type JobHandle,
	type JobInput,
	type JobState,
	type ListModelsInput,
	type PollCredentials,
	type Protocol,
	type SubmitResult,
	type TranscribeInput,
	type TranscribeResult,
	type TranscribeSegment,
	readJson,
	trimBase,
} from "./types";

const DEFAULT_BASE = "https://api.modelink.ai/v1";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function toFiniteNumber(value: unknown): number | undefined {
	const parsed = typeof value === "string" ? Number(value) : value;
	return typeof parsed === "number" && Number.isFinite(parsed)
		? parsed
		: undefined;
}

/** CJK scripts (Chinese, Japanese kana, Korean) are captioned without spaces. */
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

function countCjk(text: string): number {
	let count = 0;
	for (const char of text) {
		if (CJK_PATTERN.test(char)) count += 1;
	}
	return count;
}

interface TimedText {
	text: string;
	start: number;
	end: number;
}

function readTimedTexts({
	list,
	textKey,
}: {
	list: unknown;
	textKey: string;
}): TimedText[] {
	const result: TimedText[] = [];
	if (!Array.isArray(list)) return result;
	for (const entry of list) {
		if (!isRecord(entry)) continue;
		const text =
			typeof entry[textKey] === "string" ? entry[textKey].trim() : "";
		const start = toFiniteNumber(entry.start);
		const end = toFiniteNumber(entry.end);
		if (!text || start === undefined || end === undefined || end <= start) {
			continue;
		}
		result.push({ text, start, end });
	}
	return result;
}

/** Qwen's native shape: `sentences` with millisecond `begin_time` bounds. */
function readSentenceTexts(list: unknown): TimedText[] {
	const result: TimedText[] = [];
	if (!Array.isArray(list)) return result;
	for (const entry of list) {
		if (!isRecord(entry)) continue;
		const text = typeof entry.text === "string" ? entry.text.trim() : "";
		const startMs = toFiniteNumber(entry.begin_time);
		const endMs = toFiniteNumber(entry.end_time);
		if (!text || startMs === undefined || endMs === undefined) continue;
		if (endMs <= startMs) continue;
		result.push({ text, start: startMs / 1000, end: endMs / 1000 });
	}
	return result;
}

/** Join tokens: spaces between Latin words, none between CJK characters. */
function joinTexts(items: Array<{ text: string }>): string {
	let result = "";
	let previousWasLatin = false;
	for (const item of items) {
		const isLatin = countCjk(item.text) === 0;
		if (result && isLatin && previousWasLatin) result += " ";
		result += item.text;
		previousWasLatin = isLatin;
	}
	return result.trim();
}

/**
 * Rebuild caption-sized lines from per-word timestamps.
 *
 * Qwen's `segments` is often one entry for the whole request (a 19-second
 * paragraph came back as a single segment), while `words` carries accurate
 * bounds for every token. Grouping tokens by punctuation, pause and length
 * yields subtitles that can actually be read, with real timing.
 */
function groupWordsIntoSegments(words: TimedText[]): TranscribeSegment[] {
	const CJK_MAX_CHARS = 20;
	const LATIN_MAX_WORDS = 10;
	const MAX_SEGMENT_SECONDS = 8;
	const groups: TranscribeSegment[] = [];
	let current: TimedText[] = [];
	let currentStart: number | null = null;
	let cjkChars = 0;
	let latinWords = 0;
	let lastEnd: number | null = null;

	const flush = (): void => {
		if (current.length === 0) return;
		const first = current[0];
		const last = current[current.length - 1];
		const text = joinTexts(current);
		if (first && last && text) {
			groups.push({ text, start: first.start, end: last.end });
		}
		current = [];
		currentStart = null;
		cjkChars = 0;
		latinWords = 0;
		lastEnd = null;
	};

	for (const word of words) {
		const cjk = countCjk(word.text);
		const isLatin = cjk === 0;

		// Decide before adding the token so a word is never cut in half: a
		// silence gap, the length cap, or the time cap starts a new caption.
		if (current.length > 0) {
			const pause = lastEnd !== null && word.start - lastEnd >= 1;
			const tooLong =
				cjkChars + cjk > CJK_MAX_CHARS ||
				(isLatin && latinWords + 1 > LATIN_MAX_WORDS);
			const tooSlow =
				currentStart !== null && word.end - currentStart > MAX_SEGMENT_SECONDS;
			if (pause || tooLong || tooSlow) flush();
		}

		if (current.length === 0) currentStart = word.start;
		current.push(word);
		cjkChars += cjk;
		if (isLatin) latinWords += 1;
		lastEnd = word.end;

		const endsSentence = /[。！？!?；;]$/.test(word.text);
		const endsClause = /[，,、：:]$/.test(word.text);
		if (endsSentence || (endsClause && (cjkChars >= 8 || latinWords >= 6))) {
			flush();
		}
	}
	flush();
	return groups;
}

/**
 * Pull timestamped lines out of an OpenAI-style verbose transcript.
 *
 * Vendors differ in which arrays they populate: `words` (when present) is the
 * most precise and is regrouped for readability, `segments` is the documented
 * fallback, and Qwen's native payload uses `sentences`. When none of them is
 * present we fall back to the whole text spanning the request's audio
 * duration — the caller can still split it into readable pieces.
 */
function parseTranscribeSegments({
	payload,
	durationSeconds,
}: {
	payload: Record<string, unknown>;
	durationSeconds: number;
}): TranscribeSegment[] {
	const words = readTimedTexts({ list: payload.words, textKey: "word" });
	if (words.length > 0) {
		const grouped = groupWordsIntoSegments(words);
		if (grouped.length > 0) return grouped;
	}

	const segments = readTimedTexts({ list: payload.segments, textKey: "text" });
	if (segments.length > 0) return segments;

	const sentences = readSentenceTexts(payload.sentences);
	if (sentences.length > 0) return sentences;

	const text = typeof payload.text === "string" ? payload.text.trim() : "";
	return text ? [{ text, start: 0, end: Math.max(durationSeconds, 0.01) }] : [];
}

/**
 * Modelink's `verbose_json` path is backed by an upstream stream that ends
 * without a finalized transcript once the audio gets long (measured: 50 s
 * works, 60 s returns 502). `json`/`text` survive long audio but carry no
 * timestamps. So a long request is cut into short sub-chunks that each stay
 * under the limit; their word timestamps are offset, stitched and deduped by
 * the same midpoint rule the local worker uses.
 */
const ASR_SUBCHUNK_SECONDS = 35;
const ASR_SUBCHUNK_OVERLAP_SECONDS = 2;
const ASR_SUBCHUNK_CONCURRENCY = 3;
const WAV_HEADER_BYTES = 44;

interface WavInfo {
	format: number;
	channels: number;
	sampleRate: number;
	byteRate: number;
	bitsPerSample: number;
	dataOffset: number;
	dataSize: number;
}

interface AsrChunk {
	wav: Uint8Array;
	offsetSeconds: number;
	boundarySeconds: number;
	durationSeconds: number;
}

function readAscii({
	bytes,
	offset,
}: {
	bytes: Uint8Array;
	offset: number;
}): string {
	return String.fromCharCode(
		bytes[offset] ?? 0,
		bytes[offset + 1] ?? 0,
		bytes[offset + 2] ?? 0,
		bytes[offset + 3] ?? 0,
	);
}

function writeAscii({
	target,
	offset,
	text,
}: {
	target: Uint8Array;
	offset: number;
	text: string;
}): void {
	for (let index = 0; index < text.length; index += 1) {
		target[offset + index] = text.charCodeAt(index);
	}
}

/** Locate the `fmt ` and `data` chunks of a PCM WAV. Null when not canonical. */
function readWavInfo({ bytes }: { bytes: Uint8Array }): WavInfo | null {
	if (bytes.byteLength < WAV_HEADER_BYTES) return null;
	if (
		readAscii({ bytes, offset: 0 }) !== "RIFF" ||
		readAscii({ bytes, offset: 8 }) !== "WAVE"
	) {
		return null;
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 12;
	let format = 0;
	let channels = 0;
	let sampleRate = 0;
	let byteRate = 0;
	let bitsPerSample = 0;

	while (offset + 8 <= bytes.byteLength) {
		const id = readAscii({ bytes, offset });
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (body > bytes.byteLength) return null;

		if (id === "fmt " && size >= 16 && body + 16 <= bytes.byteLength) {
			format = view.getUint16(body, true);
			channels = view.getUint16(body + 2, true);
			sampleRate = view.getUint32(body + 4, true);
			byteRate = view.getUint32(body + 8, true);
			bitsPerSample = view.getUint16(body + 14, true);
		} else if (id === "data") {
			const dataSize = Math.min(size, bytes.byteLength - body);
			if (!sampleRate || !byteRate || dataSize <= 0) return null;
			return {
				format,
				channels,
				sampleRate,
				byteRate,
				bitsPerSample,
				dataOffset: body,
				dataSize,
			};
		}
		offset = body + size + (size % 2);
	}
	return null;
}

/** Canonical 44-byte PCM header around one slice of the original samples. */
function buildWav({
	header,
	info,
	start,
	end,
}: {
	header: Uint8Array;
	info: WavInfo;
	start: number;
	end: number;
}): Uint8Array {
	const dataSize = end - start;
	const output = new Uint8Array(WAV_HEADER_BYTES + dataSize);
	const view = new DataView(output.buffer);
	writeAscii({ target: output, offset: 0, text: "RIFF" });
	view.setUint32(4, 36 + dataSize, true);
	writeAscii({ target: output, offset: 8, text: "WAVE" });
	writeAscii({ target: output, offset: 12, text: "fmt " });
	view.setUint32(16, 16, true); // fmt chunk size
	view.setUint16(20, info.format, true);
	view.setUint16(22, info.channels, true);
	view.setUint32(24, info.sampleRate, true);
	view.setUint32(28, info.byteRate, true);
	view.setUint16(
		32,
		Math.round((info.channels * info.bitsPerSample) / 8),
		true,
	);
	view.setUint16(34, info.bitsPerSample, true);
	writeAscii({ target: output, offset: 36, text: "data" });
	view.setUint32(40, dataSize, true);
	output.set(
		header.subarray(info.dataOffset + start, info.dataOffset + end),
		WAV_HEADER_BYTES,
	);
	return output;
}

function wholeAsrChunk(input: TranscribeInput): AsrChunk {
	return {
		wav: input.audio,
		offsetSeconds: 0,
		boundarySeconds: input.durationSeconds,
		durationSeconds: input.durationSeconds,
	};
}

/**
 * Only canonical 16-bit mono PCM is split; anything else is sent whole and
 * left to the upstream (the browser always sends the canonical form).
 */
function splitWavForAsr(input: TranscribeInput): AsrChunk[] {
	const info = readWavInfo({ bytes: input.audio });
	if (
		!info ||
		info.format !== 1 ||
		info.channels !== 1 ||
		info.bitsPerSample !== 16
	) {
		return [wholeAsrChunk(input)];
	}

	const totalSeconds = info.dataSize / info.byteRate;
	if (totalSeconds <= ASR_SUBCHUNK_SECONDS + ASR_SUBCHUNK_OVERLAP_SECONDS) {
		return [wholeAsrChunk(input)];
	}

	const chunkBytes = Math.floor(ASR_SUBCHUNK_SECONDS * info.byteRate);
	const overlapBytes = Math.floor(ASR_SUBCHUNK_OVERLAP_SECONDS * info.byteRate);
	const stepBytes = Math.max(1, chunkBytes - overlapBytes);
	const chunks: AsrChunk[] = [];

	for (let start = 0; start < info.dataSize; start += stepBytes) {
		const end = Math.min(info.dataSize, start + chunkBytes);
		const isLast = end >= info.dataSize;
		// Each chunk owns [offset, boundary); the overlap tail is transcribed
		// again by the next chunk, so midpoint dedupe keeps it exactly once.
		const boundary = isLast
			? info.dataSize
			: Math.min(info.dataSize, end - overlapBytes);
		chunks.push({
			wav: buildWav({ header: input.audio, info, start, end }),
			offsetSeconds: start / info.byteRate,
			boundarySeconds: boundary / info.byteRate,
			durationSeconds: (end - start) / info.byteRate,
		});
		if (isLast) break;
	}
	return chunks;
}

/** Run `run` over items with a small concurrency cap, preserving order. */
async function mapWithConcurrency<T, R>({
	items,
	limit,
	run,
}: {
	items: T[];
	limit: number;
	run: (item: T) => Promise<R>;
}): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let nextIndex = 0;
	const workers = Array.from(
		{ length: Math.min(limit, items.length) },
		async () => {
			for (;;) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= items.length) return;
				const item = items[index];
				if (item === undefined) return;
				results[index] = await run(item);
			}
		},
	);
	await Promise.all(workers);
	return results;
}

/**
 * 「音频里没有可识别词语」是上游对纯音乐 / 无人声音频的确定性回答，不是
 * 故障：换 response_format 或换渠道重试只会得到同样的 400。识别到它就直接
 * 交空结果，由路由退点并以「未生成任何字幕」收尾。
 */
const ASR_NO_WORDS_PATTERN = /ASR_RESPONSE_HAVE_NO_WORDS/;

async function requestTranscription({
	base,
	apiKey,
	model,
	audio,
	language,
	sampleRate,
}: {
	base: string;
	apiKey: string;
	model: string;
	audio: Uint8Array;
	language?: string;
	sampleRate: number;
}): Promise<Record<string, unknown>> {
	const common = {
		model,
		input_audio: {
			data: Buffer.from(audio).toString("base64"),
			format: "wav",
		},
		...(language ? { language } : {}),
		sample_rate: String(sampleRate),
		temperature: 0,
	};
	const bodies: Array<Record<string, unknown>> = [
		{
			...common,
			response_format: "verbose_json",
			timestamp_granularities: ["segment"],
		},
		{ ...common, response_format: "verbose_json" },
		{ ...common, response_format: "json" },
	];

	let payload: unknown;
	let lastFailure = "";
	for (let index = 0; index < bodies.length; index += 1) {
		const response = await fetch(`${base}/audio/transcriptions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify(bodies[index]),
		});
		if (response.ok) {
			payload = await readJson(response);
			break;
		}
		const raw = await response.text();
		lastFailure = `${response.status}: ${raw}`;
		if (response.status === 400 && ASR_NO_WORDS_PATTERN.test(raw)) {
			return { text: "", segments: [], words: [] };
		}
		// Only a rejected optional field is worth a plainer retry; auth,
		// quota and malformed-audio errors would just repeat.
		if (response.status !== 400 || index === bodies.length - 1) {
			throw new Error(`Modelink 语音转写失败 (${lastFailure})`);
		}
	}
	if (!isRecord(payload)) {
		throw new Error(`Modelink 语音转写返回异常 (${lastFailure})`);
	}
	return payload;
}

/**
 * 七牛海外 Modelink — an OpenAI-compatible aggregation endpoint.
 *
 * Three shapes live here:
 * - Synchronous image generation (`POST /images/generations` returns the
 *   finished pictures directly, `b64_json` or `url`).
 * - Async video generation (`POST /videos/generations` with a Gemini-style
 *   `instances` body returns a job id, polled at
 *   `GET /videos/generations/{id}` — veo models only).
 * - Synchronous speech-to-text (`POST /audio/transcriptions`, an OpenAI
 *   transcription endpoint taking base64 WAV; qwen-audio-asr models).
 */
/**
 * Parse one SSE line from a chat-completions stream into its text delta.
 * Null for anything that carries no content (keep-alives, `[DONE]`, role-only
 * chunks, foreign payloads).
 */
export function parseChatSseLine(line: string): string | null {
	if (!line.startsWith("data:")) return null;
	const payload = line.slice(5).trim();
	if (!payload || payload === "[DONE]") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	const first = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
	if (!isRecord(first) || !isRecord(first.delta)) return null;
	const content = first.delta.content;
	return typeof content === "string" && content ? content : null;
}

export const modelinkProtocol: Protocol = {
	id: "modelink",
	label: "七牛 Modelink",
	families: ["video", "image", "asr", "llm"],
	supportsImageInput: false,
	defaultBaseUrl: DEFAULT_BASE,

	// OpenAI-compatible chat completion, streamed as SSE. Resolves with the
	// full concatenated text; upstream errors surface as plain Errors after
	// the response headers, aborts propagate to the caller.
	async chatStream({
		baseUrl,
		apiKey,
		model,
		messages,
		signal,
		onDelta,
	}: ChatStreamInput): Promise<{ text: string }> {
		const base = trimBase(baseUrl) || DEFAULT_BASE;
		const response = await fetch(`${base}/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify({
				model,
				messages,
				stream: true,
				temperature: 0.7,
			}),
			signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(
				`Modelink 对话失败 (${response.status}): ${await response.text().catch(() => "")}`,
			);
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		// SSE events can split across chunks; keep the trailing partial line.
		let buffer = "";
		let text = "";
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					const delta = parseChatSseLine(line.trim());
					if (delta) {
						text += delta;
						onDelta(delta);
					}
				}
			}
			const delta = parseChatSseLine(buffer.trim());
			if (delta) {
				text += delta;
				onDelta(delta);
			}
		} finally {
			reader.releaseLock();
		}
		return { text };
	},

	// OpenAI-compatible catalogue; doubles as the connectivity probe.
	async listModels(input: ListModelsInput): Promise<string[]> {
		const base = trimBase(input.baseUrl) || DEFAULT_BASE;
		const response = await fetch(`${base}/models`, {
			headers: { Authorization: `Bearer ${input.apiKey}` },
		});
		if (!response.ok) {
			throw new Error(
				`Modelink 拉取模型失败 (${response.status}): ${await response.text()}`,
			);
		}
		const payload = await readJson(response);
		let list: unknown;
		if (payload && typeof payload === "object" && "data" in payload) {
			list = payload.data;
		}
		if (!Array.isArray(list)) {
			throw new Error(`Modelink 模型列表返回异常: ${JSON.stringify(payload)}`);
		}
		return list
			.map((entry) =>
				entry &&
				typeof entry === "object" &&
				"id" in entry &&
				typeof entry.id === "string"
					? entry.id
					: "",
			)
			.filter((id) => Boolean(id))
			.sort();
	},

	/**
	 * OpenAI-style transcription. Audio longer than the gateway's safe
	 * `verbose_json` window is split into sub-chunks (see the constants above);
	 * the caller still gets one result and is billed once per route call.
	 */
	async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
		const base = trimBase(input.baseUrl) || DEFAULT_BASE;
		const chunks = splitWavForAsr(input);
		const results = await mapWithConcurrency({
			items: chunks,
			limit: ASR_SUBCHUNK_CONCURRENCY,
			run: async (chunk) => {
				const payload = await requestTranscription({
					base,
					apiKey: input.apiKey,
					model: input.model,
					audio: chunk.wav,
					language: input.language,
					sampleRate: input.sampleRate,
				});
				const segments = parseTranscribeSegments({
					payload,
					durationSeconds: chunk.durationSeconds,
				})
					.map((segment) => ({
						...segment,
						start: segment.start + chunk.offsetSeconds,
						end: segment.end + chunk.offsetSeconds,
					}))
					.filter((segment) => {
						const midpoint = (segment.start + segment.end) / 2;
						return (
							midpoint >= chunk.offsetSeconds &&
							midpoint < chunk.boundarySeconds
						);
					});
				return {
					segments,
					text: typeof payload.text === "string" ? payload.text.trim() : "",
					language:
						typeof payload.language === "string" ? payload.language : undefined,
				};
			},
		});

		const segments = results.flatMap((result) => result.segments);
		const text =
			joinTexts(segments) ||
			results
				.map((result) => result.text)
				.filter(Boolean)
				.join(" ");
		const language =
			results.find((result) => result.language)?.language ?? input.language;
		return { text, segments, language };
	},

	async generateImage(input: GenerateImageInput): Promise<GenerateImageResult> {
		const base = trimBase(input.baseUrl) || DEFAULT_BASE;
		// 参考图：火山格式（Seedream）收 string[]（多图融合）；gemini 的中转
		// 结构只收单个 string，多图会让上游自行报错。无参考图不带字段。
		const image =
			input.images && input.images.length > 0
				? input.images.length === 1
					? input.images[0]
					: input.images
				: undefined;
		// response_format 只有火山格式（Seedream）认：它的默认是临时 url 直链，
		// 浏览器跨域取不到。OpenAI 格式（GPT Image / Gemini / SenseNova）默认
		// 就回 b64_json，并且会以 "Unknown parameter" 直接 400 拒绝该字段。
		const isVolcengine = /\/volcengine\//.test(base);
		const response = await fetch(`${base}/images/generations`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${input.apiKey}`,
			},
			body: JSON.stringify({
				model: input.model,
				prompt: input.prompt,
				n: input.count,
				size: input.size,
				...(isVolcengine ? { response_format: "b64_json" } : {}),
				...(image !== undefined ? { image } : {}),
			}),
		});
		if (!response.ok) {
			throw new Error(
				`Modelink 生图失败 (${response.status}): ${await response.text()}`,
			);
		}
		const payload = await readJson(response);
		let items: unknown;
		if (payload && typeof payload === "object" && "data" in payload) {
			items = payload.data;
		}
		if (!Array.isArray(items)) {
			throw new Error(`Modelink 生图返回异常: ${JSON.stringify(payload)}`);
		}
		const dataUrls: string[] = [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			if ("b64_json" in item && typeof item.b64_json === "string") {
				dataUrls.push(`data:image/png;base64,${item.b64_json}`);
			} else if ("url" in item && typeof item.url === "string") {
				dataUrls.push(item.url);
			}
		}
		if (dataUrls.length === 0) {
			throw new Error(`Modelink 生图返回了空结果: ${JSON.stringify(payload)}`);
		}
		return { dataUrls };
	},

	// Async video generation: Gemini-style `instances` body, veo models only.
	async submit(input: JobInput): Promise<SubmitResult> {
		const base = trimBase(input.baseUrl) || DEFAULT_BASE;
		const generationConfig: Record<string, unknown> = {};
		if (typeof input.duration === "number" && input.duration > 0) {
			generationConfig["durationSeconds"] = Math.round(input.duration);
		}
		const response = await fetch(`${base}/videos/generations`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${input.apiKey}`,
			},
			body: JSON.stringify({
				model: input.model,
				instances: [{ prompt: input.prompt ?? "" }],
				...(Object.keys(generationConfig).length > 0
					? { generationConfig }
					: {}),
			}),
		});
		if (!response.ok) {
			throw new Error(
				`Modelink 视频提交失败 (${response.status}): ${await response.text()}`,
			);
		}
		const payload = await readJson(response);
		let jobId: string | undefined;
		if (payload && typeof payload === "object" && "id" in payload) {
			jobId = typeof payload.id === "string" ? payload.id : undefined;
		}
		if (!jobId) {
			throw new Error(`Modelink 视频提交返回异常: ${JSON.stringify(payload)}`);
		}
		return { jobId };
	},

	// eslint-disable-next-line opencut/prefer-object-params -- signature is fixed by the Protocol interface
	async poll(
		handle: JobHandle,
		credentials: PollCredentials,
	): Promise<JobState> {
		const base = trimBase(handle.baseUrl) || DEFAULT_BASE;
		const response = await fetch(
			`${base}/videos/generations/${encodeURIComponent(handle.jobId)}`,
			{ headers: { Authorization: `Bearer ${credentials.apiKey}` } },
		);
		if (!response.ok) {
			throw new Error(`Modelink 视频轮询失败 (${response.status})`);
		}
		const payload = await readJson(response);
		let status = "";
		if (payload && typeof payload === "object" && "status" in payload) {
			status = typeof payload.status === "string" ? payload.status : "";
		}
		const normalized = status.toLowerCase();

		if (
			normalized === "completed" ||
			normalized === "succeeded" ||
			normalized === "success"
		) {
			let url: string | undefined;
			if (payload && typeof payload === "object" && "data" in payload) {
				const data = payload.data;
				if (data && typeof data === "object" && "videos" in data) {
					const videos = data.videos;
					if (Array.isArray(videos)) {
						const first = videos[0];
						if (typeof first === "string") {
							url = first;
						} else if (
							first &&
							typeof first === "object" &&
							"url" in first &&
							typeof first.url === "string"
						) {
							url = first.url;
						}
					}
				}
			}
			return url
				? { state: "done", url }
				: { state: "failed", error: "Modelink 返回了空视频地址" };
		}
		if (normalized === "failed" || normalized === "error") {
			let message = "";
			if (payload && typeof payload === "object" && "message" in payload) {
				message = typeof payload.message === "string" ? payload.message : "";
			}
			return {
				state: "failed",
				error: `Modelink: ${message || "生成失败"}`,
			};
		}
		return { state: "pending" };
	},
};

/**
 * Same Modelink relay, but reference-image jobs go to `/images/edits` —
 * the OpenAI-format image-edit endpoint (GPT Image / SenseNova families).
 * `/images/generations` rejects a reference `images` array on these models.
 * Text-to-image models should stay on the plain `modelink` protocol.
 */
export const modelinkEditsProtocol: Protocol = {
	...modelinkProtocol,
	id: "modelink-edits",
	label: "七牛 Modelink Edits",

	async generateImage(input: GenerateImageInput): Promise<GenerateImageResult> {
		const base = trimBase(input.baseUrl) || DEFAULT_BASE;
		if (!input.images?.length) {
			throw new Error("该模型仅支持参考图生图（/images/edits）");
		}
		// SenseNova and MiniMax document `images` as `{ image_url }` objects;
		// the GPT / Gemini families take the plain data-URL strings.
		const objectImages =
			input.model.startsWith("sensenova/") ||
			input.model.startsWith("minimax/");
		const response = await fetch(`${base}/images/edits`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${input.apiKey}`,
			},
			body: JSON.stringify({
				model: input.model,
				prompt: input.prompt,
				n: input.count,
				size: input.size,
				images: objectImages
					? input.images.map((image_url) => ({ image_url }))
					: input.images,
			}),
		});
		if (!response.ok) {
			throw new Error(
				`Modelink 图片编辑失败 (${response.status}): ${await response.text()}`,
			);
		}
		const payload = await readJson(response);
		let items: unknown;
		if (payload && typeof payload === "object" && "data" in payload) {
			items = payload.data;
		}
		if (!Array.isArray(items)) {
			throw new Error(`Modelink 图片编辑返回异常: ${JSON.stringify(payload)}`);
		}
		const dataUrls: string[] = [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			if ("b64_json" in item && typeof item.b64_json === "string") {
				dataUrls.push(`data:image/png;base64,${item.b64_json}`);
			} else if ("url" in item && typeof item.url === "string") {
				dataUrls.push(item.url);
			}
		}
		if (dataUrls.length === 0) {
			throw new Error(
				`Modelink 图片编辑返回了空结果: ${JSON.stringify(payload)}`,
			);
		}
		return { dataUrls };
	},
};
