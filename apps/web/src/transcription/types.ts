import type { LocaleKey } from "@/locale";
import type { LanguageCode } from "./languages";

export type TranscriptionLanguage = LanguageCode | "auto";

export interface TranscriptionSegment {
	text: string;
	start: number;
	end: number;
}

export interface TranscriptionResult {
	text: string;
	segments: TranscriptionSegment[];
	language: string;
}

export type TranscriptionStatus =
	| "idle"
	| "loading-model"
	| "transcribing"
	| "complete"
	| "error";

export interface TranscriptionProgress {
	status: TranscriptionStatus;
	progress: number;
	message?: string;
}

/** Built-in Whisper models — the ones that run inside this browser. */
export type LocalTranscriptionModelId =
	| "whisper-tiny"
	| "whisper-base"
	| "whisper-small"
	| "whisper-medium"
	| "whisper-large-v3-turbo";

/**
 * A local Whisper id, or the id of an admin-configured cloud ASR model
 * (`ai_models.kind = "asr"`, e.g. "qwen-audio-3.0-asr-flash"). The trailing
 * intersection keeps id autocompletion for the built-ins while accepting the
 * admin's catalogue ids.
 */
export type TranscriptionModelId =
	| LocalTranscriptionModelId
	| (string & {});

export interface TranscriptionModel {
	id: TranscriptionModelId;
	/** Non-display identifier retained for logging/diagnostics. */
	name: string;
	labelKey: LocaleKey;
	huggingFaceId: string;
	descriptionKey: LocaleKey;
}

export interface CaptionChunk {
	text: string;
	startTime: number;
	duration: number;
}
