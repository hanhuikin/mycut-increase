import type {
	TranscriptionLanguage,
	TranscriptionProgress,
	TranscriptionResult,
	TranscriptionSegment,
} from "@/transcription/types";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "@/transcription/audio";

/**
 * Client side of cloud speech-to-text.
 *
 * The upstream model accepts at most 5 minutes of audio per request, and the
 * ingress caps request bodies at 10 MB, so audio is uploaded in 4-minute WAV
 * chunks. Chunks overlap by two seconds; a line belongs to exactly one chunk by
 * its midpoint, the same rule the local worker uses, so nothing is duplicated
 * or lost at the seam.
 */

/** 4 minutes of 16 kHz mono PCM16 is ~7.7 MB — safely under both limits. */
export const CLOUD_CHUNK_SECONDS = 4 * 60;
export const CLOUD_CHUNK_OVERLAP_SECONDS = 2;
const WAV_HEADER_BYTES = 44;
const CANCELLED_MESSAGE = "Transcription cancelled";
/** Segments longer than this are split by sentence for readable captions. */
const LONG_SEGMENT_SECONDS = 30;
const LONG_SEGMENT_CHARS = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function writeAscii({
	view,
	offset,
	text,
}: {
	view: DataView;
	offset: number;
	text: string;
}): void {
	for (let index = 0; index < text.length; index += 1) {
		view.setUint8(offset + index, text.charCodeAt(index));
	}
}

/**
 * Float samples → 16-bit mono PCM WAV. Compression is deliberately omitted:
 * the upstream accepts plain WAV and a browser encoder (MediaRecorder) would
 * either need a realtime pass or a second decoding library.
 */
export function encodeWav({
	samples,
	sampleRate,
}: {
	samples: Float32Array;
	sampleRate: number;
}): ArrayBuffer {
	const dataBytes = samples.length * 2;
	const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
	const view = new DataView(buffer);

	writeAscii({ view, offset: 0, text: "RIFF" });
	view.setUint32(4, 36 + dataBytes, true);
	writeAscii({ view, offset: 8, text: "WAVE" });
	writeAscii({ view, offset: 12, text: "fmt " });
	view.setUint32(16, 16, true); // fmt chunk size
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	writeAscii({ view, offset: 36, text: "data" });
	view.setUint32(40, dataBytes, true);

	for (let index = 0; index < samples.length; index += 1) {
		const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
		view.setInt16(
			WAV_HEADER_BYTES + index * 2,
			sample < 0 ? sample * 0x8000 : sample * 0x7fff,
			true,
		);
	}
	return buffer;
}

/**
 * Split a long piece of text into sentence-sized pieces. Only used when the
 * vendor returned coarse timestamps (or none at all): without it a four-minute
 * chunk would become a single four-minute caption.
 */
/** CJK scripts (Chinese, Japanese kana, Korean) are captioned without spaces. */
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

function splitTextPieces(text: string): string[] {
	const sentences = text.match(/[^。！？!?；;.\n]+[。！？!?；;.\n]?/g) ?? [
		text,
	];
	const pieces: string[] = [];
	for (const sentence of sentences) {
		const trimmed = sentence.trim();
		if (!trimmed) continue;
		// 只有中日韩文本才按字符数硬切：英文按字符切会把单词切成两半，
		// 整句交给 buildCaptionChunks 按词数分配时间即可。
		if (!CJK_PATTERN.test(trimmed)) {
			pieces.push(trimmed);
			continue;
		}
		if (trimmed.length <= LONG_SEGMENT_CHARS) {
			pieces.push(trimmed);
			continue;
		}
		const clauses = trimmed.match(/[^，,、：:]+[，,、：:]?/g) ?? [trimmed];
		for (const clause of clauses) {
			const cleaned = clause.trim();
			if (!cleaned) continue;
			for (let index = 0; index < cleaned.length; index += LONG_SEGMENT_CHARS) {
				pieces.push(cleaned.slice(index, index + LONG_SEGMENT_CHARS));
			}
		}
	}
	return pieces;
}

/** Distribute one segment's text across its time span, proportional to length. */
function splitSegmentByText(
	segment: TranscriptionSegment,
): TranscriptionSegment[] {
	const pieces = splitTextPieces(segment.text);
	if (pieces.length <= 1) return [segment];
	const totalChars = pieces.reduce((sum, piece) => sum + piece.length, 0);
	const span = Math.max(0.01, segment.end - segment.start);
	let cursor = segment.start;
	return pieces.map((piece) => {
		const duration = (piece.length / Math.max(1, totalChars)) * span;
		const start = cursor;
		cursor += duration;
		return { text: piece, start, end: cursor };
	});
}

/** Add absolute offsets, expand coarse segments, then dedupe the overlap. */
function normalizeChunkSegments({
	segments,
	offsetSeconds,
	boundarySeconds,
}: {
	segments: TranscriptionSegment[];
	offsetSeconds: number;
	boundarySeconds: number;
}): TranscriptionSegment[] {
	const result: TranscriptionSegment[] = [];
	for (const segment of segments) {
		if (!segment.text.trim()) continue;
		const start = offsetSeconds + segment.start;
		const end = offsetSeconds + Math.max(segment.end, segment.start);
		const absolute = { text: segment.text.trim(), start, end };
		const expanded =
			end - start > LONG_SEGMENT_SECONDS
				? splitSegmentByText(absolute)
				: [absolute];
		for (const piece of expanded) {
			const midpoint = (piece.start + piece.end) / 2;
			if (midpoint < offsetSeconds || midpoint >= boundarySeconds) continue;
			result.push(piece);
		}
	}
	return result;
}

function parseResponseSegments({
	payload,
	durationSeconds,
}: {
	payload: Record<string, unknown>;
	durationSeconds: number;
}): TranscriptionSegment[] {
	const raw = Array.isArray(payload.segments) ? payload.segments : [];
	const segments: TranscriptionSegment[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const text = typeof entry.text === "string" ? entry.text : "";
		const start = Number(entry.start);
		const end = Number(entry.end);
		if (
			!text.trim() ||
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			end <= start
		) {
			continue;
		}
		segments.push({ text, start, end });
	}

	if (segments.length > 0) return segments;

	const text = typeof payload.text === "string" ? payload.text.trim() : "";
	return text ? [{ text, start: 0, end: Math.max(durationSeconds, 0.01) }] : [];
}

async function toCloudError(response: Response): Promise<Error> {
	const parsed: unknown = await response.json().catch(() => null);
	const body = isRecord(parsed) ? parsed : {};
	const code = typeof body.error === "string" ? body.error : "";
	const cost = typeof body.cost === "number" ? body.cost : "?";
	const balance = typeof body.balance === "number" ? body.balance : "?";
	const details = Array.isArray(body.details)
		? body.details.filter((entry): entry is string => typeof entry === "string")
		: [];
	switch (code) {
		case "unauthenticated":
			return new Error("云端转写需要先登录");
		case "insufficient":
			return new Error(`点数不足：本次需要 ${cost} 点，当前 ${balance} 点`);
		case "model_unavailable":
		case "model_not_asr":
			return new Error("云端转写模型不可用，请联系管理员");
		case "daily_limit":
			return new Error("今日云端转写次数已达上限");
		case "pro_required":
			return new Error("云端转写需要 Pro 权限");
		case "no_channel_available":
			return new Error(
				"管理员尚未为云端转写模型配置可用的渠道（请在管理页绑定 Modelink 渠道并填写 Key）",
			);
		case "audio_too_large":
			return new Error("音频片段超过上传上限");
		case "all_channels_failed":
			return new Error(details.join("; ") || "所有云端转写渠道均失败");
		default:
			return new Error(`云端转写请求失败 (${response.status})`);
	}
}

export async function transcribeWithCloud({
	audioData,
	language,
	modelId,
	sampleRate = DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	signal,
	onProgress,
}: {
	audioData: Float32Array;
	sampleRate?: number;
	language?: TranscriptionLanguage;
	/** System model id from the admin catalogue (kind `asr`). */
	modelId: string;
	signal?: AbortSignal;
	onProgress?: (progress: TranscriptionProgress) => void;
}): Promise<TranscriptionResult> {
	const totalSamples = audioData.length;
	const sliceSamples = Math.max(
		1,
		Math.floor(CLOUD_CHUNK_SECONDS * sampleRate),
	);
	const overlapSamples = Math.min(
		sliceSamples - 1,
		Math.floor(CLOUD_CHUNK_OVERLAP_SECONDS * sampleRate),
	);

	const segments: TranscriptionSegment[] = [];
	let detectedLanguage: string | undefined;
	let sliceStart = 0;

	onProgress?.({
		status: "transcribing",
		progress: 0,
		message: "Transcribing audio...",
	});

	while (sliceStart < totalSamples) {
		if (signal?.aborted) throw new Error(CANCELLED_MESSAGE);

		const isLastSlice = sliceStart + sliceSamples >= totalSamples;
		const sliceEnd = Math.min(
			totalSamples,
			sliceStart + sliceSamples + (isLastSlice ? 0 : overlapSamples),
		);
		const nextSliceStart = Math.min(
			totalSamples,
			sliceStart + sliceSamples - overlapSamples,
		);
		const offsetSeconds = sliceStart / sampleRate;
		const durationSeconds = (sliceEnd - sliceStart) / sampleRate;
		const boundarySeconds = nextSliceStart / sampleRate;

		const wav = encodeWav({
			samples: audioData.subarray(sliceStart, sliceEnd),
			sampleRate,
		});
		const form = new FormData();
		form.append("file", new Blob([wav], { type: "audio/wav" }), "chunk.wav");
		form.append("modelId", modelId);
		form.append("sampleRate", String(sampleRate));
		form.append("refId", crypto.randomUUID());
		if (language && language !== "auto") form.append("language", language);

		let response: Response;
		try {
			response = await fetch("/api/ai/transcribe", {
				method: "POST",
				body: form,
				signal,
			});
		} catch (error) {
			if (signal?.aborted) throw new Error(CANCELLED_MESSAGE);
			throw error;
		}
		if (!response.ok) throw await toCloudError(response);

		const payload: unknown = await response.json().catch(() => null);
		if (!isRecord(payload)) {
			throw new Error("云端转写返回异常");
		}
		if (typeof payload.language === "string" && payload.language) {
			detectedLanguage = payload.language;
		}

		const rawSegments = parseResponseSegments({
			payload,
			durationSeconds,
		});
		segments.push(
			...normalizeChunkSegments({
				segments: rawSegments,
				offsetSeconds,
				boundarySeconds,
			}),
		);

		onProgress?.({
			status: "transcribing",
			progress: Math.min(
				100,
				(Math.min(totalSamples, sliceStart + sliceSamples) / totalSamples) *
					100,
			),
			message: "Transcribing audio...",
		});

		sliceStart = nextSliceStart;
	}

	return {
		text: segments
			.map((segment) => segment.text)
			.join(" ")
			.trim(),
		segments,
		language: detectedLanguage ?? language ?? "auto",
	};
}
