import type { MediaAsset } from "@/media/types";
import type { ElementRef } from "@/timeline/types";
import type { TranscriptionSegment } from "@/transcription/types";

/**
 * 选中多个音视频块转写时，相邻间隔不超过该阈值的片段合并为同一段音频窗口：
 * - 连续/重叠片段（例如切开的对白，或同时间段的视频+配音）一次混音转写，不断句、
 *   也不触发多次云端 ASR 计费请求；
 * - 相隔较远的片段拆成独立窗口，避免在中间填充大段静音导致额外内存、时长与上传开销。
 */
export const TRANSCRIPTION_WINDOW_MERGE_GAP_SECONDS = 2;

export interface SelectedTranscriptionTarget {
	trackId: string;
	elementId: string;
	name: string;
	type: "audio" | "video";
	startTime: number;
	duration: number;
}

export type TranscriptionSelectionReason =
	| "ready"
	| "none_selected"
	| "no_audio_video_selected"
	| "selected_muted"
	| "selected_has_no_audio";

export interface TranscriptionSelectionSummary {
	targets: SelectedTranscriptionTarget[];
	reason: TranscriptionSelectionReason;
}

export interface TranscriptionWindow {
	startTime: number;
	duration: number;
	elementIds: string[];
}

interface TranscriptionElementLike {
	id: string;
	type: string;
	name: string;
	startTime: number;
	duration: number;
	params: { readonly muted?: unknown };
	mediaId?: string;
	sourceType?: "upload" | "library";
	isSourceAudioEnabled?: boolean;
}

interface TranscriptionTrackLike {
	id: string;
	type: string;
	muted?: boolean;
	elements: readonly TranscriptionElementLike[];
}

export interface TranscriptionTracksLike {
	overlay: readonly TranscriptionTrackLike[];
	main: TranscriptionTrackLike;
	audio: readonly TranscriptionTrackLike[];
}

export type TranscriptionMediaAssetLike = Pick<
	MediaAsset,
	"id" | "type" | "hasAudio"
>;

function isTrackAudioMuted({
	track,
}: {
	track: TranscriptionTrackLike;
}): boolean {
	return (track.type === "audio" || track.type === "video") && track.muted === true;
}

function hasUsableAudioSource({
	element,
	mediaMap,
}: {
	element: TranscriptionElementLike;
	mediaMap: ReadonlyMap<string, TranscriptionMediaAssetLike>;
}): boolean {
	if (element.type === "audio") {
		if (element.sourceType === "upload") {
			const asset = element.mediaId ? mediaMap.get(element.mediaId) : null;
			return Boolean(asset);
		}
		return true;
	}

	if (element.type === "video") {
		if (element.isSourceAudioEnabled === false) return false;
		const asset = element.mediaId ? mediaMap.get(element.mediaId) : null;
		return Boolean(
			asset &&
				(asset.type === "video" || asset.type === "audio") &&
				asset.hasAudio !== false,
		);
	}

	return false;
}

/**
 * 从当前时间轴选区解析出可转写的音视频块。
 *
 * 规则与音频提取（media/audio.ts）保持一致：仅保留 audio/video 且未静音、
 * 存在有效音轨且时长大于 0 的片段；若选区里没有可转写片段，返回具体原因，
 * 供面板直接提示用户。
 */
export function resolveSelectedTranscriptionTargets({
	tracks,
	mediaAssets,
	selectedElements,
}: {
	tracks: TranscriptionTracksLike | null;
	mediaAssets: readonly TranscriptionMediaAssetLike[];
	selectedElements: readonly ElementRef[];
}): TranscriptionSelectionSummary {
	if (!tracks || selectedElements.length === 0) {
		return { targets: [], reason: "none_selected" };
	}

	const allTracks: readonly TranscriptionTrackLike[] = [
		...tracks.overlay,
		tracks.main,
		...tracks.audio,
	];
	const trackMap = new Map<string, TranscriptionTrackLike>(
		allTracks.map((track) => [track.id, track]),
	);
	const mediaMap = new Map<string, TranscriptionMediaAssetLike>(
		mediaAssets.map((asset) => [asset.id, asset]),
	);

	const seen = new Set<string>();
	const targets: SelectedTranscriptionTarget[] = [];
	let resolvedCount = 0;
	let sawAudioVideo = false;
	let sawMutedWithAudio = false;

	for (const ref of selectedElements) {
		const key = `${ref.trackId}:${ref.elementId}`;
		if (seen.has(key)) continue;
		seen.add(key);

		const track = trackMap.get(ref.trackId);
		const element = track?.elements.find((item) => item.id === ref.elementId);
		if (!track || !element) continue;

		resolvedCount += 1;
		if (element.type !== "audio" && element.type !== "video") continue;
		sawAudioVideo = true;

		if (element.duration <= 0) continue;
		if (!hasUsableAudioSource({ element, mediaMap })) continue;

		const isMuted =
			isTrackAudioMuted({ track }) || element.params.muted === true;
		if (isMuted) {
			sawMutedWithAudio = true;
			continue;
		}

		targets.push({
			trackId: track.id,
			elementId: element.id,
			name: element.name,
			type: element.type,
			startTime: element.startTime,
			duration: element.duration,
		});
	}

	if (targets.length > 0) {
		targets.sort((left, right) => {
			if (left.startTime !== right.startTime) {
				return left.startTime - right.startTime;
			}
			return left.duration - right.duration;
		});
		return { targets, reason: "ready" };
	}

	if (resolvedCount === 0) {
		return { targets: [], reason: "none_selected" };
	}
	if (!sawAudioVideo) {
		return { targets: [], reason: "no_audio_video_selected" };
	}
	if (sawMutedWithAudio) {
		return { targets: [], reason: "selected_muted" };
	}
	return { targets: [], reason: "selected_has_no_audio" };
}

/**
 * 把选中的音视频块合并为按时间排序的提取窗口。
 * 重叠、紧邻或间隔 ≤ `mergeGapTicks` 的片段并入同一个窗口；间隔更大的拆开。
 */
export function buildTranscriptionWindows({
	targets,
	mergeGapTicks = 0,
}: {
	targets: readonly SelectedTranscriptionTarget[];
	mergeGapTicks?: number;
}): TranscriptionWindow[] {
	const valid = targets
		.filter((target) => target.duration > 0)
		.toSorted((left, right) => {
			if (left.startTime !== right.startTime) {
				return left.startTime - right.startTime;
			}
			return left.duration - right.duration;
		});

	if (valid.length === 0) return [];

	const safeMergeGap = Math.max(0, mergeGapTicks);
	const windows: TranscriptionWindow[] = [];

	let currentStart = valid[0].startTime;
	let currentEnd = valid[0].startTime + valid[0].duration;
	let currentIds: string[] = [valid[0].elementId];

	for (let index = 1; index < valid.length; index += 1) {
		const target = valid[index];
		const targetEnd = target.startTime + target.duration;

		if (target.startTime <= currentEnd + safeMergeGap) {
			currentEnd = Math.max(currentEnd, targetEnd);
			if (!currentIds.includes(target.elementId)) {
				currentIds.push(target.elementId);
			}
			continue;
		}

		windows.push({
			startTime: currentStart,
			duration: currentEnd - currentStart,
			elementIds: currentIds,
		});
		currentStart = target.startTime;
		currentEnd = targetEnd;
		currentIds = [target.elementId];
	}

	windows.push({
		startTime: currentStart,
		duration: currentEnd - currentStart,
		elementIds: currentIds,
	});

	return windows;
}

/**
 * 将单个窗口内从 0 秒起算的转写分段映射回时间轴绝对时间，并钳制在窗口范围内，
 * 防止模型时间戳轻微越界导致字幕飘到相邻片段外或与后续窗口重叠。
 */
export function offsetTranscriptionSegments({
	segments,
	offsetSeconds,
	maxDurationSeconds,
}: {
	segments: readonly TranscriptionSegment[];
	offsetSeconds: number;
	maxDurationSeconds: number;
}): TranscriptionSegment[] {
	if (maxDurationSeconds <= 0) return [];

	const result: TranscriptionSegment[] = [];
	for (const segment of segments) {
		const text = segment.text.trim();
		if (!text) continue;

		const localStart = Math.max(
			0,
			Math.min(maxDurationSeconds, segment.start),
		);
		const localEnd = Math.max(0, Math.min(maxDurationSeconds, segment.end));
		if (!Number.isFinite(localStart) || !Number.isFinite(localEnd)) continue;
		if (localEnd <= localStart) continue;

		result.push({
			text,
			start: offsetSeconds + localStart,
			end: offsetSeconds + localEnd,
		});
	}

	return result;
}
