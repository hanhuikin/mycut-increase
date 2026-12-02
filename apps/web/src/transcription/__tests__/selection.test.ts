import { describe, expect, test } from "bun:test";
import {
	buildTranscriptionWindows,
	offsetTranscriptionSegments,
	resolveSelectedTranscriptionTargets,
	type TranscriptionMediaAssetLike,
	type TranscriptionTracksLike,
} from "../selection";

const TICKS = 1000;

function makeScene(): {
	tracks: TranscriptionTracksLike;
	mediaAssets: TranscriptionMediaAssetLike[];
} {
	const mediaAssets: TranscriptionMediaAssetLike[] = [
		{ id: "m-video-audio", type: "video", hasAudio: true },
		{ id: "m-video-silent", type: "video", hasAudio: false },
		{ id: "m-audio-upload", type: "audio", hasAudio: true },
		{ id: "m-image", type: "image", hasAudio: false },
	];

	const tracks: TranscriptionTracksLike = {
		overlay: [
			{
				id: "t-text",
				type: "text",
				elements: [
					{
						id: "el-text",
						type: "text",
						name: "Title",
						startTime: 0,
						duration: 5 * TICKS,
						params: {},
					},
				],
			},
			{
				id: "t-video-muted",
				type: "video",
				muted: true,
				elements: [
					{
						id: "el-video-muted-track",
						type: "video",
						name: "MutedTrackClip.mp4",
						mediaId: "m-video-audio",
						startTime: 2 * TICKS,
						duration: 4 * TICKS,
						params: {},
					},
				],
			},
		],
		main: {
			id: "t-main",
			type: "video",
			muted: false,
			elements: [
				{
					id: "el-video-1",
					type: "video",
					name: "Clip1.mp4",
					mediaId: "m-video-audio",
					startTime: 10 * TICKS,
					duration: 8 * TICKS,
					params: {},
				},
				{
					id: "el-video-silent",
					type: "video",
					name: "Silent.mp4",
					mediaId: "m-video-silent",
					startTime: 20 * TICKS,
					duration: 5 * TICKS,
					params: {},
				},
				{
					id: "el-video-separated",
					type: "video",
					name: "Separated.mp4",
					mediaId: "m-video-audio",
					isSourceAudioEnabled: false,
					startTime: 26 * TICKS,
					duration: 5 * TICKS,
					params: {},
				},
				{
					id: "el-video-muted-el",
					type: "video",
					name: "MutedEl.mp4",
					mediaId: "m-video-audio",
					startTime: 32 * TICKS,
					duration: 5 * TICKS,
					params: { muted: true },
				},
				{
					id: "el-image",
					type: "image",
					name: "Photo.png",
					mediaId: "m-image",
					startTime: 40 * TICKS,
					duration: 3 * TICKS,
					params: {},
				},
			],
		},
		audio: [
			{
				id: "t-audio",
				type: "audio",
				muted: false,
				elements: [
					{
						id: "el-audio-upload",
						type: "audio",
						sourceType: "upload",
						mediaId: "m-audio-upload",
						name: "Voice.mp3",
						startTime: 5 * TICKS,
						duration: 6 * TICKS,
						params: {},
					},
					{
						id: "el-audio-library",
						type: "audio",
						sourceType: "library",
						name: "LibraryClip",
						startTime: 100 * TICKS,
						duration: 12 * TICKS,
						params: {},
					},
				],
			},
		],
	};

	return { tracks, mediaAssets };
}

describe("resolveSelectedTranscriptionTargets", () => {
	test("未选中任何元素时返回 none_selected", () => {
		const { tracks, mediaAssets } = makeScene();
		const result = resolveSelectedTranscriptionTargets({
			tracks,
			mediaAssets,
			selectedElements: [],
		});
		expect(result).toEqual({ targets: [], reason: "none_selected" });
	});

	test("选中已删除的失效引用时返回 none_selected", () => {
		const { tracks, mediaAssets } = makeScene();
		const result = resolveSelectedTranscriptionTargets({
			tracks,
			mediaAssets,
			selectedElements: [{ trackId: "t-main", elementId: "missing" }],
		});
		expect(result).toEqual({ targets: [], reason: "none_selected" });
	});

	test("仅选中文字或图片时返回 no_audio_video_selected", () => {
		const { tracks, mediaAssets } = makeScene();
		const result = resolveSelectedTranscriptionTargets({
			tracks,
			mediaAssets,
			selectedElements: [
				{ trackId: "t-text", elementId: "el-text" },
				{ trackId: "t-main", elementId: "el-image" },
			],
		});
		expect(result).toEqual({ targets: [], reason: "no_audio_video_selected" });
	});

	test("仅选中无音轨或已分离音频的视频时返回 selected_has_no_audio", () => {
		const { tracks, mediaAssets } = makeScene();
		expect(
			resolveSelectedTranscriptionTargets({
				tracks,
				mediaAssets,
				selectedElements: [{ trackId: "t-main", elementId: "el-video-silent" }],
			}).reason,
		).toBe("selected_has_no_audio");

		expect(
			resolveSelectedTranscriptionTargets({
				tracks,
				mediaAssets,
				selectedElements: [
					{ trackId: "t-main", elementId: "el-video-separated" },
				],
			}).reason,
		).toBe("selected_has_no_audio");
	});

	test("选中已静音片段或静音轨道片段时返回 selected_muted", () => {
		const { tracks, mediaAssets } = makeScene();
		expect(
			resolveSelectedTranscriptionTargets({
				tracks,
				mediaAssets,
				selectedElements: [
					{ trackId: "t-main", elementId: "el-video-muted-el" },
				],
			}).reason,
		).toBe("selected_muted");

		expect(
			resolveSelectedTranscriptionTargets({
				tracks,
				mediaAssets,
				selectedElements: [
					{ trackId: "t-video-muted", elementId: "el-video-muted-track" },
				],
			}).reason,
		).toBe("selected_muted");
	});

	test("混合选区会过滤非音频与无效项、去重并按开始时间排序", () => {
		const { tracks, mediaAssets } = makeScene();
		const result = resolveSelectedTranscriptionTargets({
			tracks,
			mediaAssets,
			selectedElements: [
				{ trackId: "t-audio", elementId: "el-audio-library" },
				{ trackId: "t-text", elementId: "el-text" },
				{ trackId: "t-main", elementId: "el-video-1" },
				{ trackId: "t-main", elementId: "el-video-1" },
				{ trackId: "t-main", elementId: "el-video-muted-el" },
				{ trackId: "t-audio", elementId: "el-audio-upload" },
			],
		});

		expect(result.reason).toBe("ready");
		expect(result.targets.map((target) => target.elementId)).toEqual([
			"el-audio-upload",
			"el-video-1",
			"el-audio-library",
		]);
	});
});

describe("buildTranscriptionWindows", () => {
	test("重叠、紧邻与短间隔片段合并为同一窗口，远间隔拆分为多个窗口", () => {
		const windows = buildTranscriptionWindows({
			mergeGapTicks: 2 * TICKS,
			targets: [
				{
					trackId: "t-audio",
					elementId: "far",
					name: "Far",
					type: "audio",
					startTime: 120 * TICKS,
					duration: 15 * TICKS,
				},
				{
					trackId: "t-main",
					elementId: "clip-a",
					name: "A",
					type: "video",
					startTime: 10 * TICKS,
					duration: 10 * TICKS,
				},
				{
					trackId: "t-audio",
					elementId: "clip-b",
					name: "B",
					type: "audio",
					startTime: 18 * TICKS,
					duration: 7 * TICKS,
				},
				{
					trackId: "t-main",
					elementId: "clip-c",
					name: "C",
					type: "video",
					startTime: 27 * TICKS,
					duration: 5 * TICKS,
				},
			],
		});

		expect(windows).toEqual([
			{
				startTime: 10 * TICKS,
				duration: 22 * TICKS,
				elementIds: ["clip-a", "clip-b", "clip-c"],
			},
			{
				startTime: 120 * TICKS,
				duration: 15 * TICKS,
				elementIds: ["far"],
			},
		]);
	});
});

describe("offsetTranscriptionSegments", () => {
	test("将局部时间戳偏移回时间轴绝对时间，钳制越界并丢弃空文本", () => {
		const shifted = offsetTranscriptionSegments({
			offsetSeconds: 30,
			maxDurationSeconds: 10,
			segments: [
				{ text: "  hello  ", start: -0.5, end: 2.5 },
				{ text: "   ", start: 3, end: 4 },
				{ text: "tail", start: 8, end: 11.4 },
				{ text: "beyond", start: 10.5, end: 12 },
			],
		});

		expect(shifted).toEqual([
			{ text: "hello", start: 30, end: 32.5 },
			{ text: "tail", start: 38, end: 40 },
		]);
	});
});
