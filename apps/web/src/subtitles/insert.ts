import type { EditorCore } from "@/core";
import {
	AddTrackCommand,
	BatchCommand,
	InsertElementCommand,
} from "@/commands";
import { canPlaceTimeSpansOnTrack } from "@/timeline/placement/overlap";
import { buildSubtitleTextElement } from "./build-subtitle-text-element";
import { isCaptionElement } from "./caption-element";
import type { SubtitleCue } from "./types";

export function insertCaptionChunksAsTextTrack({
	editor,
	captions,
}: {
	editor: EditorCore;
	captions: SubtitleCue[];
}): string | null {
	if (captions.length === 0) {
		return null;
	}

	const canvasSize = editor.project.getActive().settings.canvasSize;
	const elements = captions.map((caption, index) =>
		buildSubtitleTextElement({
			index,
			caption,
			canvasSize,
		}),
	);
	const timeSpans = elements.map((element) => ({
		startTime: element.startTime,
		duration: element.duration,
	}));

	// 分次按片段转写时，优先复用已有且不重叠的字幕轨，避免每转写一段就叠一条新轨；
	// 若时间范围与现有字幕重叠（如重转同一段），则新建字幕轨，不覆盖原有字幕。
	// 被隐藏的字幕轨不复用：插进去的字幕用户看不见。
	const existingCaptionTrack = editor.scenes
		.getActiveScene()
		.tracks.overlay.find(
			(track) =>
				track.type === "text" &&
				!track.hidden &&
				track.elements.some((element) => isCaptionElement({ element })) &&
				canPlaceTimeSpansOnTrack({ track, timeSpans }),
		);

	if (existingCaptionTrack) {
		const trackId = existingCaptionTrack.id;
		const insertCommands = elements.map(
			(element) =>
				new InsertElementCommand({
					placement: { mode: "explicit", trackId },
					element,
				}),
		);
		editor.command.execute({
			command: new BatchCommand(insertCommands),
		});
		return trackId;
	}

	const addTrackCommand = new AddTrackCommand({ type: "text", index: 0 });
	const trackId = addTrackCommand.getTrackId();
	const insertCommands = elements.map(
		(element) =>
			new InsertElementCommand({
				placement: { mode: "explicit", trackId },
				element,
			}),
	);
	editor.command.execute({
		command: new BatchCommand([addTrackCommand, ...insertCommands]),
	});

	return trackId;
}
