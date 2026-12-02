import { Button } from "@/components/ui/button";
import { useLocale } from "@/locale/locale-context";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useEditor } from "@/editor/use-editor";
import { TRANSCRIPTION_DIAGNOSTICS_SCOPE } from "@/transcription/diagnostics";
import { TRANSCRIPTION_LANGUAGES } from "@/transcription/supported-languages";
import type {
	CaptionChunk,
	TranscriptionLanguage,
	TranscriptionModelId,
} from "@/transcription/types";
import { insertCaptionChunksAsTextTrack } from "@/subtitles/insert";
import { parseSubtitleFile } from "@/subtitles/parse";
import { exportSrt, exportVtt } from "@/subtitles/export";
import { mediaTimeFromSeconds, TICKS_PER_SECOND } from "@/wasm";
import { Spinner } from "@/components/ui/spinner";
import { useTranscriptionQueue } from "@/transcription/task-store";
import {
	getDeviceDecision,
	readDevicePreference,
	refreshDeviceDecision,
	subscribeDeviceDecision,
	writeDevicePreference,
	type TranscriptionDevicePreference,
} from "@/services/transcription/strategy";
import { transcriptionService } from "@/services/transcription/service";
import {
	transcriptionDeviceHintKey,
	transcriptionStepLabel,
} from "@/transcription/labels";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
} from "@/components/section";
import {
	AlertCircleIcon,
	CloudUploadIcon,
	Download02Icon,
	PaintBrushIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { DiagnosticSeverity } from "@/diagnostics/types";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { ColorPicker } from "@/components/ui/color-picker";
import {
	DEFAULT_TRANSCRIPTION_MODEL,
	TRANSCRIPTION_MODELS,
} from "@/transcription/models";
import { useBilling } from "@/services/billing/client";
import { resolveModelLabel } from "@/services/ai-video/models";
import { toast } from "sonner";
import { isCaptionElement } from "@/subtitles/caption-element";
import {
	resolveSelectedTranscriptionTargets,
	type TranscriptionSelectionReason,
} from "@/transcription/selection";

const SELECTION_HINT_KEYS: Record<
	Exclude<TranscriptionSelectionReason, "ready">,
	"captions.select_hint_none_selected" |
		"captions.select_hint_no_audio_video" |
		"captions.select_hint_muted" |
		"captions.select_hint_no_audio"
> = {
	none_selected: "captions.select_hint_none_selected",
	no_audio_video_selected: "captions.select_hint_no_audio_video",
	selected_muted: "captions.select_hint_muted",
	selected_has_no_audio: "captions.select_hint_no_audio",
};

function formatClipRange({
	startSeconds,
	durationSeconds,
}: {
	startSeconds: number;
	durationSeconds: number;
}): string {
	const format = (seconds: number): string => {
		const clamped = Math.max(0, seconds);
		const m = Math.floor(clamped / 60);
		const s = Math.floor(clamped % 60);
		return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
	};
	return `${format(startSeconds)}–${format(startSeconds + durationSeconds)}`;
}

const DIAGNOSTIC_BUTTON_VARIANT: Record<
	DiagnosticSeverity,
	"caution" | "destructive-foreground"
> = {
	caution: "caution",
	error: "destructive-foreground",
};

type ProcessingState =
	| {
			status: "idle";
			error: string | null;
			warnings: string[];
	  }
	| { status: "processing"; step: string };

type ProcessingAction =
	| { type: "start"; step: string }
	| { type: "update_step"; step: string }
	| { type: "succeed"; warnings: string[] }
	| { type: "fail"; error: string }
	| { type: "clear" };

const IDLE_STATE: ProcessingState = {
	status: "idle",
	error: null,
	warnings: [],
};

/* eslint-disable opencut/prefer-object-params -- React reducers must accept (state, action). */
function processingReducer(
	state: ProcessingState,
	action: ProcessingAction,
): ProcessingState {
	switch (action.type) {
		case "start":
			return { status: "processing", step: action.step };
		case "update_step":
			if (state.status !== "processing") return state;
			return { status: "processing", step: action.step };
		case "succeed":
			return {
				status: "idle",
				error: null,
				warnings: action.warnings,
			};
		case "fail":
			return { status: "idle", error: action.error, warnings: [] };
		case "clear":
			return { ...IDLE_STATE };
	}
}
/* eslint-enable opencut/prefer-object-params */

export function Captions() {
	const { t, locale } = useLocale();
	const [selectedLanguage, setSelectedLanguage] =
		useState<TranscriptionLanguage>(() =>
			locale === "zh" ? "zh" : locale === "en" ? "en" : "auto",
		);
	// 默认转写语言跟随站点语言（中文站→中文、英文站→英文）；用户手动选过
	// 之后不再跟随站点语言切换。
	const userPickedLanguageRef = useRef(false);
	useEffect(() => {
		if (userPickedLanguageRef.current) return;
		setSelectedLanguage(
			locale === "zh" ? "zh" : locale === "en" ? "en" : "auto",
		);
	}, [locale]);
	// 用户手动选过的模型；null 表示还没选过，由下面的策略推导默认值。
	const [modelChoice, setModelChoice] = useState<TranscriptionModelId | null>(
		null,
	);
	const [devicePreference, setDevicePreference] =
		useState<TranscriptionDevicePreference>(() => readDevicePreference());
	const deviceDecision = useSyncExternalStore(
		subscribeDeviceDecision,
		getDeviceDecision,
	);
	// 面板一挂载就判定一次：还没转写也先告诉用户这台机器会用 GPU 还是 CPU
	useEffect(() => {
		void refreshDeviceDecision();
	}, []);
	const deviceHint = deviceDecision
		? t[transcriptionDeviceHintKey({ decision: deviceDecision })]
		: null;

	// 云端 ASR 模型来自管理员模型页（kind = "asr"）。只有真的有可用渠道时才
	// 参与选择：一个启用但没绑定 Key 的模型只会在提交后报错。
	const billing = useBilling();
	const cloudModels = useMemo(
		() =>
			[...billing.models.values()].filter(
				(model) => model.kind === "asr" && model.available !== false,
			),
		[billing.models],
	);

	/**
	 * 默认模型按机器决定：没有可用的 GPU 时用云端 ASR（快且不占本机 CPU），
	 * 有独显时仍用本地 Whisper；GPU 机器也可以手动选云端模型。这里只做推导，
	 * 用户一旦手动选择，modelChoice 就接管；选中的云端模型被管理员下线时
	 * 自动退回当前默认值。
	 */
	// 自动默认只考虑当前用户真有权限的云端模型：Free 用户被 Pro 模型锁住时
	// 退回 Whisper，否则一台没有 GPU 的机器会「默认选中但无法生成」。
	const unlockedCloudModel = cloudModels.find(
		(model) =>
			!model.requiresPro ||
			billing.plan === "pro" ||
			billing.granted.includes(model.id),
	);
	const preferredModelId: TranscriptionModelId =
		!billing.loading &&
		billing.signedIn &&
		// 用户手动指定 CPU 是明确要本地跑，不自动换成云端；只有自动判定
		// （含 GPU 运行期失败）落到 CPU 时才默认云端模型。
		devicePreference !== "cpu" &&
		deviceDecision?.device === "wasm" &&
		unlockedCloudModel
			? unlockedCloudModel.id
			: DEFAULT_TRANSCRIPTION_MODEL;
	const selectedModel =
		modelChoice &&
		(TRANSCRIPTION_MODELS.some((model) => model.id === modelChoice) ||
			cloudModels.some((model) => model.id === modelChoice))
			? modelChoice
			: preferredModelId;
	const cloudModel =
		cloudModels.find((model) => model.id === selectedModel) ?? null;
	const isCloudModel = cloudModel !== null;
	const selectedModelLabel = useMemo(() => {
		if (cloudModel) {
			return `${resolveModelLabel(t, cloudModel)}${t["captions.model_cloud_suffix"]}`;
		}
		const local = TRANSCRIPTION_MODELS.find(
			(model) => model.id === selectedModel,
		);
		return local ? t[local.labelKey] : selectedModel;
	}, [cloudModel, selectedModel, t]);
	const [processing, dispatch] = useReducer(processingReducer, IDLE_STATE);
	const containerRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const editor = useEditor();

	// 只转写选中的音视频块：选区变化时实时重算可转写片段与阻塞原因。
	const selectedElementRefs = useEditor((e) => e.selection.getSelectedElements());
	const activeTracks = useEditor((e) => e.scenes.getActiveSceneOrNull()?.tracks ?? null);
	const allMediaAssets = useEditor((e) => e.media.getAssets());
	const selection = useMemo(
		() =>
			resolveSelectedTranscriptionTargets({
				tracks: activeTracks,
				mediaAssets: allMediaAssets,
				selectedElements: selectedElementRefs,
			}),
		[activeTracks, allMediaAssets, selectedElementRefs],
	);
	const selectionScopeLabel = useMemo(() => {
		if (selection.reason !== "ready") return null;
		const names = selection.targets
			.slice(0, 3)
			.map(
				(target) =>
					`${target.name}（${formatClipRange({
						startSeconds: target.startTime / TICKS_PER_SECOND,
						durationSeconds: target.duration / TICKS_PER_SECOND,
					})}）`,
			)
			.join("、");
		const rest = selection.targets.length - 3;
		return rest > 0
			? t["captions.selection_scope_more"]
					.replace("{names}", names)
					.replace("{count}", String(rest))
			: t["captions.selection_scope"].replace("{names}", names);
	}, [selection, t]);
	const canTranscribeSelection = selection.reason === "ready";
	const selectionHint =
		selection.reason === "ready"
			? null
			: t[SELECTION_HINT_KEYS[selection.reason]];

	// 转写任务在全局 store 里跑：面板卸载/切换标签后仍继续，任务抽屉同源展示。
	const transcriptionTasks = useTranscriptionQueue((state) => state.tasks);
	const startTranscription = useTranscriptionQueue((state) => state.start);
	const cancelTranscription = useTranscriptionQueue((state) => state.cancel);
	const activeProjectId = useEditor(
		(e) => e.project.getActiveOrNull()?.metadata.id ?? null,
	);
	const projectTasks = useMemo(
		() =>
			activeProjectId
				? transcriptionTasks.filter(
						(task) => task.projectId === activeProjectId,
					)
				: [],
		[transcriptionTasks, activeProjectId],
	);
	const activeTask =
		projectTasks.find((task) => task.status === "running") ?? null;
	const anyRunning = transcriptionTasks.some(
		(task) => task.status === "running",
	);
	const latestSucceeded =
		projectTasks.find(
			(task) => task.status === "succeeded" && task.captions.length > 0,
		) ?? null;

	// 预览列表的单一来源：最近一次转写成功 / 最近一次导入，谁后发生显示谁。
	const [captions, setCaptions] = useState<CaptionChunk[]>([]);
	const syncedTaskRef = useRef<string | null>(null);
	useEffect(() => {
		if (!latestSucceeded || latestSucceeded.id === syncedTaskRef.current)
			return;
		syncedTaskRef.current = latestSucceeded.id;
		setCaptions(latestSucceeded.captions);
	}, [latestSucceeded]);

	// 自动检测语言提示：只对刚完成不久的任务弹一次。
	const toastedLanguagesRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		for (const task of projectTasks) {
			if (
				task.status !== "succeeded" ||
				task.language !== "auto" ||
				!task.detectedLanguage ||
				toastedLanguagesRef.current.has(task.id)
			) {
				continue;
			}
			const finishedAt = task.finishedAt
				? new Date(task.finishedAt).getTime()
				: 0;
			if (Date.now() - finishedAt > 60_000) {
				toastedLanguagesRef.current.add(task.id);
				continue;
			}
			toastedLanguagesRef.current.add(task.id);
			const matchedLabelKey = TRANSCRIPTION_LANGUAGES.find(
				(language) => language.code === task.detectedLanguage,
			)?.labelKey;
			toast.info(
				t["captions.detected_language"].replace(
					"{lang}",
					matchedLabelKey ? t[matchedLabelKey] : task.detectedLanguage,
				),
			);
		}
	}, [projectTasks, t]);

	const isProcessing = processing.status === "processing";
	const stepLabel = activeTask
		? transcriptionStepLabel({ task: activeTask, t })
		: null;

	// 云端模型需要登录与点数；未登录 / 无 Pro 权限时直接禁用，避免提交后
	// 才收到 401 / 403。本地 Whisper 永远免费可用。
	const cloudSignInRequired = isCloudModel && !billing.loading && !billing.signedIn;
	const cloudProLocked =
		cloudModel?.requiresPro === true &&
		billing.plan !== "pro" &&
		!billing.granted.includes(cloudModel.id);
	const cloudBlocked = cloudSignInRequired || cloudProLocked;

	const activeDiagnostics = useEditor((e) =>
		e.diagnostics.getActive({ scope: TRANSCRIPTION_DIAGNOSTICS_SCOPE }),
	);

	// 整条字幕批量样式：只圈转写生成的字幕元素。文字元素（文字面板插入的）
	// 和字幕是同样的数据，若不按来源过滤，这里的样式会连带改掉用户的文字。
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const captionTargets = useMemo(() => {
		const tracks = activeScene?.tracks.overlay.filter(
			(track) => track.type === "text",
		);
		return (
			tracks?.flatMap((track) =>
				track.elements
					.filter((element) => isCaptionElement({ element }))
					.map((element) => ({ trackId: track.id, element })),
			) ?? []
		);
	}, [activeScene]);

	const [isBatchStyleOpen, setIsBatchStyleOpen] = useState(false);
	const [batchStyle, setBatchStyle] = useState({
		fontFamily: "Arial",
		fontSize: 15,
		color: "#FFFFFF",
		fontWeight: "normal",
		lineHeight: 1.2,
	});
	const syncBatchStyleFromTimeline = () => {
		const first = captionTargets[0]?.element;
		if (!first) return;
		const { params } = first;
		setBatchStyle({
			fontFamily: String(params.fontFamily ?? "Arial"),
			fontSize: Number(params.fontSize ?? 15),
			color: String(params.color ?? "#ffffff").toUpperCase(),
			fontWeight: String(params.fontWeight ?? "normal"),
			lineHeight: Number(params.lineHeight ?? 1.2),
		});
	};

	const applyBatchStyle = () => {
		if (captionTargets.length === 0) return;
		editor.timeline.updateElements({
			updates: captionTargets.map(({ trackId, element }) => ({
				trackId,
				elementId: element.id,
				patch: {
					params: {
						fontFamily: batchStyle.fontFamily,
						fontSize: batchStyle.fontSize,
						color: batchStyle.color,
						fontWeight: batchStyle.fontWeight,
						lineHeight: batchStyle.lineHeight,
					},
				},
			})),
		});
		toast.success(
			t["captions.apply_to_all_count"].replace(
				"{count}",
				String(captionTargets.length),
			),
		);
	};

	const insertCaptions = ({
		captions,
	}: {
		captions: CaptionChunk[];
	}): boolean => {
		const trackId = insertCaptionChunksAsTextTrack({ editor, captions });
		return trackId !== null;
	};

	const handleGenerateTranscript = () => {
		if (
			!activeProjectId ||
			anyRunning ||
			cloudBlocked ||
			!canTranscribeSelection
		) {
			return;
		}
		void startTranscription({
			editor,
			projectId: activeProjectId,
			language: selectedLanguage,
			modelId: selectedModel,
			modelLabel: selectedModelLabel,
			targets: selection.targets,
			targetSummary: selectionScopeLabel ?? null,
		});
	};

	const handleCancel = () => {
		cancelTranscription();
	};

	const handleImportClick = () => {
		fileInputRef.current?.click();
	};

	const handleImportFile = async ({ file }: { file: File }) => {
		dispatch({ type: "start", step: t["captions.reading_file"] });
		try {
			const input = await file.text();
			const result = parseSubtitleFile({
				fileName: file.name,
				input,
			});

			if (result.captions.length === 0) {
				dispatch({
					type: "fail",
					error: t["subtitles.no_valid_cues"],
				});
				return;
			}

			dispatch({ type: "update_step", step: t["captions.importing"] });

			if (!insertCaptions({ captions: result.captions })) {
				dispatch({ type: "fail", error: t["captions.no_captions_generated"] });
				return;
			}

			const nextWarnings = [...result.warnings];
			if (result.skippedCueCount > 0) {
				nextWarnings.unshift(
					t["captions.import_result"]
						.replace("{count}", String(result.captions.length))
						.replace("{skipped}", String(result.skippedCueCount)),
				);
			}

			dispatch({
				type: "succeed",
				warnings: nextWarnings,
			});
			setCaptions(result.captions);
		} catch (error) {
			console.error("Subtitle import failed:", error);
			dispatch({
				type: "fail",
				error:
					error instanceof Error
						? error.message
						: t["subtitles.unexpected_error"],
			});
		}
	};

	const handleFileChange = async ({
		event,
	}: {
		event: React.ChangeEvent<HTMLInputElement>;
	}) => {
		const file = event.target.files?.[0];
		if (event.target) {
			event.target.value = "";
		}
		if (!file) return;

		await handleImportFile({ file });
	};

	const handleLanguageChange = ({ value }: { value: string }) => {
		userPickedLanguageRef.current = true;
		if (value === "auto") {
			setSelectedLanguage("auto");
			return;
		}

		const matchedLanguage = TRANSCRIPTION_LANGUAGES.find(
			(language) => language.code === value,
		);
		if (!matchedLanguage) return;
		setSelectedLanguage(matchedLanguage.code);
	};

	const handleModelChange = ({ value }: { value: string }) => {
		if (TRANSCRIPTION_MODELS.some((model) => model.id === value)) {
			setModelChoice(value);
			return;
		}
		const cloud = cloudModels.find((model) => model.id === value);
		if (cloud) {
			setModelChoice(cloud.id);
		}
	};

	const handleDeviceChange = ({ value }: { value: string }) => {
		const preference: TranscriptionDevicePreference =
			value === "gpu" || value === "cpu" ? value : "auto";
		writeDevicePreference(preference);
		setDevicePreference(preference);
		// 已加载的模型是按旧的选择建的：丢掉，下次转写按新选择重建
		transcriptionService.terminate();
		void refreshDeviceDecision();
	};

	const handleExport = async (format: "srt" | "vtt") => {
		if (captions.length === 0) {
			toast.error(t["captions.no_captions"]);
			return;
		}
		const content =
			format === "srt" ? exportSrt({ captions }) : exportVtt({ captions });
		const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `subtitles.${format}`;
		a.click();
		URL.revokeObjectURL(url);
	};

	const handleClearCaptions = () => {
		dispatch({ type: "clear" });
		setCaptions([]);
		toast.success(t["captions.clear_all"]);
	};

	const handleJumpToTime = (time: number) => {
		editor.playback.seek({ time: mediaTimeFromSeconds({ seconds: time }) });
	};

	const formatTime = (seconds: number): string => {
		const m = Math.floor(seconds / 60);
		const s = Math.floor(seconds % 60);
		return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
	};

	const error = processing.status === "idle" ? processing.error : null;
	const warnings = processing.status === "idle" ? processing.warnings : [];

	return (
		<PanelView
			title={t["tab.captions"]}
			contentClassName="px-0 flex flex-col h-full"
			actions={
				<TooltipProvider>
					<div className="flex items-center gap-1.5">
						{!isProcessing &&
							activeDiagnostics.map((diagnostic) => (
								<Tooltip key={diagnostic.id}>
									<TooltipTrigger asChild>
										<Button
											variant={DIAGNOSTIC_BUTTON_VARIANT[diagnostic.severity]}
											size="icon"
											aria-label={diagnostic.message}
										>
											<HugeiconsIcon icon={AlertCircleIcon} size={16} />
										</Button>
									</TooltipTrigger>
									<TooltipContent>{diagnostic.message}</TooltipContent>
								</Tooltip>
							))}
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={handleImportClick}
							disabled={isProcessing}
							className="items-center justify-center gap-1.5"
						>
							<HugeiconsIcon icon={CloudUploadIcon} />
							{t["captions.import"]}
						</Button>
						{captionTargets.length > 0 && (
							<Popover
								open={isBatchStyleOpen}
								onOpenChange={(open) => {
									setIsBatchStyleOpen(open);
									if (open) syncBatchStyleFromTimeline();
								}}
							>
								<PopoverTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="items-center justify-center gap-1.5"
									>
										<HugeiconsIcon icon={PaintBrushIcon} />
										{t["captions.batch_style"]}
									</Button>
								</PopoverTrigger>
								<PopoverContent align="end" className="w-60">
									<div className="flex flex-col gap-2.5">
										<p className="text-muted-foreground text-xs">
											{t["captions.batch_style_hint"].replace(
												"{count}",
												String(captionTargets.length),
											)}
										</p>
										<label className="flex flex-col gap-1">
											<span className="text-muted-foreground text-xs">
												{t["prop.font"]}
											</span>
											<Input
												value={batchStyle.fontFamily}
												onChange={(event) => {
													const value = event.currentTarget.value;
													setBatchStyle((prev) => ({
														...prev,
														fontFamily: value,
													}));
												}}
											/>
										</label>
										<label className="flex flex-col gap-1">
											<span className="text-muted-foreground text-xs">
												{t["prop.font_size"]}
											</span>
											<Input
												type="number"
												min={1}
												step={1}
												value={batchStyle.fontSize}
												onChange={(event) => {
													const value = Number(event.currentTarget.value);
													setBatchStyle((prev) => ({
														...prev,
														fontSize: value,
													}));
												}}
											/>
										</label>
										<div className="flex flex-col gap-1">
											<span className="text-muted-foreground text-xs">
												{t["prop.color"]}
											</span>
											<ColorPicker
												value={batchStyle.color.replace(/^#/, "").toUpperCase()}
												onChangeEnd={(color) =>
													setBatchStyle((prev) => ({
														...prev,
														color: `#${color.toUpperCase()}`,
													}))
												}
											/>
										</div>
										<label className="flex flex-col gap-1">
											<span className="text-muted-foreground text-xs">
												{t["prop.font_weight"]}
											</span>
											<Select
												value={batchStyle.fontWeight}
												onValueChange={(value) =>
													setBatchStyle((prev) => ({
														...prev,
														fontWeight: value,
													}))
												}
											>
												<SelectTrigger>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="normal">
														{t["prop.font_weight.normal"]}
													</SelectItem>
													<SelectItem value="bold">
														{t["prop.font_weight.bold"]}
													</SelectItem>
												</SelectContent>
											</Select>
										</label>
										<label className="flex flex-col gap-1">
											<span className="text-muted-foreground text-xs">
												{t["prop.line_height"]}
											</span>
											<Input
												type="number"
												min={0.5}
												step={0.1}
												value={batchStyle.lineHeight}
												onChange={(event) => {
													const value = Number(event.currentTarget.value);
													setBatchStyle((prev) => ({
														...prev,
														lineHeight: value,
													}));
												}}
											/>
										</label>
										<Button
											type="button"
											size="sm"
											className="mt-1"
											onClick={applyBatchStyle}
										>
											{t["captions.apply_to_all_count"].replace(
												"{count}",
												String(captionTargets.length),
											)}
										</Button>
									</div>
								</PopoverContent>
							</Popover>
						)}
						{captions.length > 0 && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="items-center justify-center gap-1.5"
									>
										<HugeiconsIcon icon={Download02Icon} />
										{t["captions.export"]}
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem onClick={() => handleExport("srt")}>
										{t["captions.export_srt"]}
									</DropdownMenuItem>
									<DropdownMenuItem onClick={() => handleExport("vtt")}>
										{t["captions.export_vtt"]}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}
					</div>
				</TooltipProvider>
			}
			ref={containerRef}
		>
			<input
				ref={fileInputRef}
				type="file"
				accept=".srt,.ass"
				className="hidden"
				onChange={(event) => void handleFileChange({ event })}
			/>
			<Section
				showTopBorder={false}
				showBottomBorder={false}
				className="flex-1"
			>
				<SectionContent className="flex flex-col gap-4 h-full pt-1">
					<SectionFields>
						<SectionField label={t["captions.language"]}>
							<Select
								value={selectedLanguage}
								onValueChange={(value) => handleLanguageChange({ value })}
							>
								<SelectTrigger>
									<SelectValue placeholder={t["captions.language"]} />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="auto">
										{t["captions.auto_detect"]}
									</SelectItem>
									{TRANSCRIPTION_LANGUAGES.map((language) => (
										<SelectItem key={language.code} value={language.code}>
											{t[language.labelKey]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</SectionField>

						<SectionField label={t["captions.model"]}>
							<Select
								value={selectedModel}
								onValueChange={(value) => handleModelChange({ value })}
								disabled={isProcessing || anyRunning}
							>
								<SelectTrigger>
									<SelectValue placeholder={t["captions.model"]} />
								</SelectTrigger>
								<SelectContent>
									<SelectGroup>
										<SelectLabel>{t["captions.model_local"]}</SelectLabel>
										{TRANSCRIPTION_MODELS.map((model) => (
											<SelectItem key={model.id} value={model.id}>
												{t[model.labelKey]}
											</SelectItem>
										))}
									</SelectGroup>
									{cloudModels.length > 0 && (
										<SelectGroup>
											<SelectLabel>{t["captions.model_cloud"]}</SelectLabel>
											{cloudModels.map((model) => (
												<SelectItem key={model.id} value={model.id}>
													{resolveModelLabel(t, model)}
													{t["captions.model_cloud_suffix"]}
												</SelectItem>
											))}
										</SelectGroup>
									)}
								</SelectContent>
							</Select>
						</SectionField>

						{/* 云端模型不用本机 GPU / CPU，设备选择只对本地 Whisper 有意义 */}
						{!isCloudModel && (
							<SectionField label={t["captions.device"]}>
								<Select
									value={devicePreference}
									onValueChange={(value) => handleDeviceChange({ value })}
									disabled={isProcessing || anyRunning}
								>
									<SelectTrigger>
										<SelectValue placeholder={t["captions.device"]} />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="auto">
											{deviceDecision
												? t["captions.device_auto_effective"].replace(
														"{device}",
														deviceDecision.device === "webgpu"
															? t["captions.device_gpu"]
															: t["captions.device_cpu"],
													)
												: t["captions.device_auto"]}
										</SelectItem>
										<SelectItem value="gpu">
											{t["captions.device_gpu"]}
										</SelectItem>
										<SelectItem value="cpu">
											{t["captions.device_cpu"]}
										</SelectItem>
									</SelectContent>
								</Select>
							</SectionField>
						)}
					</SectionFields>

					{/* 本机为什么用 GPU / CPU：核显机器转写慢，不说明的话像是卡住了 */}
					{isCloudModel ? (
						<p className="text-muted-foreground text-xs leading-relaxed">
							{t["captions.device_hint_cloud"]}
						</p>
					) : (
						deviceHint && (
							<p className="text-muted-foreground text-xs leading-relaxed">
								{deviceHint}
							</p>
						)
					)}
					{isCloudModel &&
						cloudModel?.pricePerCall != null &&
						cloudModel.pricePerCall > 0 && (
							<p className="text-muted-foreground text-xs leading-relaxed">
								{t["captions.cloud_cost_hint"].replace(
									"{count}",
									String(cloudModel.pricePerCall),
								)}
							</p>
						)}
					{cloudSignInRequired && (
						<p className="text-caution text-xs leading-relaxed">
							{t["captions.cloud_sign_in_required"]}
						</p>
					)}
					{cloudProLocked && (
						<p className="text-caution text-xs leading-relaxed">
							{t["model.pro_locked"]}
						</p>
					)}

						{/* 转写范围：只转写时间轴上选中的音视频块，未选中时说明原因 */}
						<div className="text-muted-foreground text-xs leading-relaxed">
							<p>{t["captions.select_hint"]}</p>
							{selectionHint && <p>{selectionHint}</p>}
							{selectionScopeLabel && (
								<p className="text-foreground">{selectionScopeLabel}</p>
							)}
						</div>

						<div className="flex flex-col gap-2">
							<div className="flex gap-2">
								<Button
									type="button"
									className="flex-1"
									onClick={handleGenerateTranscript}
									disabled={
										isProcessing ||
										anyRunning ||
										activeDiagnostics.length > 0 ||
										cloudBlocked ||
										!canTranscribeSelection
									}
								>
									{(isProcessing || anyRunning) && <Spinner className="mr-1" />}
									{activeTask
										? stepLabel
										: isProcessing
											? processing.step
											: anyRunning
												? t["captions.transcribing"]
												: canTranscribeSelection
													? t["captions.generate_for_selection"]
													: t["captions.generate"]}
							</Button>
							{activeTask && (
								<Button type="button" variant="outline" onClick={handleCancel}>
									{t["captions.cancel"]}
								</Button>
							)}
						</div>
						{/* 转写进度条：与任务抽屉同源（task.progress） */}
						{activeTask && activeTask.progress != null && (
							<div className="bg-border h-1 overflow-hidden rounded-full">
								<div
									className="bg-primary/80 h-full transition-[width]"
									style={{
										width: `${Math.min(100, Math.max(2, activeTask.progress))}%`,
									}}
								/>
							</div>
						)}
					</div>

					{/* 字幕预览列表 */}
					{captions.length > 0 && (
						<div className="flex flex-col gap-1 min-h-0">
							<div className="flex items-center justify-between">
								<span className="text-muted-foreground text-xs">
									{t["captions.transcribe"]}（{captions.length}）
								</span>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={handleClearCaptions}
									className="h-6 text-xs text-muted-foreground hover:text-destructive"
								>
									{t["captions.clear_all"]}
								</Button>
							</div>
							<div className="scrollbar-hidden max-h-[200px] overflow-y-auto rounded-md border">
								{captions.map((caption, index) => (
									<button
										key={`${caption.startTime}-${index}`}
										type="button"
										className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted/50 transition-colors border-b last:border-b-0"
										onClick={() => handleJumpToTime(caption.startTime)}
									>
										<span className="text-muted-foreground w-6 shrink-0 tabular-nums">
											{index + 1}
										</span>
										<span className="text-muted-foreground w-12 shrink-0 tabular-nums">
											{formatTime(caption.startTime)}
										</span>
										<span className="truncate">{caption.text}</span>
									</button>
								))}
							</div>
						</div>
					)}

					{error && (
						<div className="bg-destructive/10 border-destructive/20 rounded-md border p-3">
							<p className="text-destructive text-sm">{error}</p>
						</div>
					)}
					{warnings.length > 0 && (
						<div className="rounded-md border border-amber-500/20 bg-amber-500/10 p-3">
							<ul className="space-y-1 text-sm text-amber-700">
								{warnings.map((warning) => (
									<li key={warning}>{warning}</li>
								))}
							</ul>
						</div>
					)}
				</SectionContent>
			</Section>
		</PanelView>
	);
}
