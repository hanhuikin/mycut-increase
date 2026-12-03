"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { PanelView } from "./base-panel";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { toast } from "sonner";
import { useEditor } from "@/editor/use-editor";
import { useLocale } from "@/locale/locale-context";
import type { LocaleKey } from "@/locale";
import { AiVideoMediaPickerDialog } from "./ai-video-media-picker";
import { AiVideoFramePickerDialog } from "./ai-video-frame-picker";
import type { MediaAsset } from "@/media/types";
import {
	applyCameraMovement,
	CAMERA_MOVEMENTS,
	resolveModelDescription,
	resolveModelLabel,
	type CameraMovement,
	type VideoGenMode,
} from "@/services/ai-video/models";
import {
	estimateCost,
	useBilling,
} from "@/services/billing/client";
import { BalanceChip, RedeemForm } from "@/components/billing/balance-chip";
import { PromptAssistButton } from "@/components/ai/prompt-assist-button";
import { useTaskQueue } from "@/components/editor/task-queue/provider";
import { useAssetsPanelStore } from "../assets-panel-store";
import { generateUUID } from "@/utils/id";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	ArrowDown01Icon,
	ImageAdd02Icon,
	PlusSignIcon,
} from "@hugeicons/core-free-icons";

type Duration = 4 | 5 | 8 | 10 | 12 | 15 | "auto";
type Resolution = "480p" | "720p" | "1080p";
type AspectRatio =
	"16:9" | "9:16" | "4:3" | "3:4" | "1:1" | "21:9" | "adaptive";
type ShotDuration = 4 | 5 | 8 | 10;

interface Shot {
	id: string;
	prompt: string;
	duration: ShotDuration;
	/** Image-to-video storyboard: each shot carries its own start frame. */
	imageDataUrl?: string;
	imageName?: string;
	/**
	 * The library asset a video-sourced frame came from, kept only so the
	 * frame picker can re-open on it. The applied frame itself is a fixed
	 * dataURL and survives the asset being deleted.
	 */
	sourceAsset?: MediaAsset;
	imageTimeLabel?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

const REFUSAL_KEY: Record<string, LocaleKey> = {
	pro_required: "billing.error.pro_required",
	daily_limit: "billing.error.daily_limit",
	unauthenticated: "billing.error.unauthenticated",
};

const DURATIONS: Duration[] = [4, 5, 8, 10, 12, 15, "auto"];
const SHOT_DURATIONS: ShotDuration[] = [4, 5, 8, 10];
const RESOLUTIONS: { value: Resolution; label: string; price: string }[] = [
	{ value: "720p", label: "720p", price: "~$0.10/s" },
	{ value: "1080p", label: "1080p", price: "~$0.25/s" },
];
const ASPECT_RATIOS: { value: AspectRatio; labelKey: LocaleKey }[] = [
	{ value: "16:9", labelKey: "ai_video.aspect_16_9" },
	{ value: "9:16", labelKey: "ai_video.aspect_9_16" },
	{ value: "1:1", labelKey: "ai_video.aspect_1_1" },
	{ value: "4:3", labelKey: "ai_video.aspect_4_3" },
	{ value: "3:4", labelKey: "ai_video.aspect_3_4" },
	{ value: "21:9", labelKey: "ai_video.aspect_21_9" },
	{ value: "adaptive", labelKey: "ai_video.aspect_adaptive" },
];

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

const SELECT_CLASSES =
	"h-9 w-full rounded-md border bg-background px-3 text-sm";

function createShot(): Shot {
	return { id: generateUUID(), prompt: "", duration: 5 };
}

/** Type/size rules shared by the single image picker and the per-shot pickers. */
const validateImageFile = (file: File): LocaleKey | null => {
	if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
		return "ai_video.image_invalid_type";
	}
	if (file.size > MAX_IMAGE_BYTES) {
		return "ai_video.image_too_large";
	}
	return null;
};

const readImageAsDataUrl = ({ file }: { file: File }): Promise<string | null> =>
	new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () =>
			resolve(typeof reader.result === "string" ? reader.result : null);
		reader.onerror = () => resolve(null);
		reader.readAsDataURL(file);
	});

export function AIVideoView() {
	const activeProject = useEditor((e) => e.project.getActiveOrNull());
	const { t } = useLocale();

	const [mode, setMode] = useState<VideoGenMode>("text-to-video");
	const [modelId, setModelId] = useState<string | null>(null);
	const [duration, setDuration] = useState<Duration>("auto");
	const [resolution, setResolution] = useState<Resolution>("720p");
	const [aspectRatio, setAspectRatio] = useState<AspectRatio>("16:9");
	const [generateAudio, setGenerateAudio] = useState(false);

	const [prompt, setPrompt] = useState("");

	const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
	const [imageName, setImageName] = useState("");
	const [motionPrompt, setMotionPrompt] = useState("");
	const imageInputRef = useRef<HTMLInputElement>(null);

	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [cameraMovement, setCameraMovement] = useState<CameraMovement>("auto");
	const [storyboardEnabled, setStoryboardEnabled] = useState(false);
	const [shots, setShots] = useState<Shot[]>(() => [createShot()]);
	/** Which storyboard shot the shared per-shot file input is picking for. */
	const [pendingImageShotId, setPendingImageShotId] = useState<string | null>(
		null,
	);
	const shotImageInputRef = useRef<HTMLInputElement>(null);

	/**
	 * Which target the media-library picker is choosing for: "single" for the
	 * one reference image, or a storyboard shot id. Null when closed.
	 */
	const [pickerTarget, setPickerTarget] = useState<"single" | string | null>(
		null,
	);

	/**
	 * Which target the frame picker is scrubbing for, and the single-mode
	 * source asset behind the applied frame (kept so 取帧 can re-open on it;
	 * see Shot.sourceAsset for the storyboard equivalent).
	 */
	const [frameTarget, setFrameTarget] = useState<"single" | string | null>(
		null,
	);
	const [singleSourceAsset, setSingleSourceAsset] = useState<MediaAsset | null>(
		null,
	);

	/** Project media the library picker offers: stills and clips only. */
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const pickerAssets = useMemo(
		() =>
			mediaAssets.filter(
				(asset) => asset.type === "video" || asset.type === "image",
			),
		[mediaAssets],
	);

	const [isGenerating, setIsGenerating] = useState(false);
	// ✨ AI 增强流式期间为 true：禁用提示词/运动描述 textarea 与生成按钮
	const [assistBusy, setAssistBusy] = useState(false);
	const [progress, setProgress] = useState("");

	const billing = useBilling();
	const taskQueue = useTaskQueue();
	const { setActiveTab } = useAssetsPanelStore();

	/** Video models the billing API exposes for the current mode. */
	/** Video models the billing API exposes for the current mode. In i2v,
	 * models whose gateway only takes public http(s) start images are hidden:
	 * a locally picked frame is a data: URI they reject outright, so showing
	 * them would just end in all_channels_failed. */
	const availableModels = useMemo(
		() =>
			[...billing.models.values()].filter(
				(model) =>
					model.kind === "video" &&
					model.modes.includes(mode) &&
					!(
						mode === "image-to-video" &&
						model.startImagePolicy === "public-url-only"
					),
			),
		[billing.models, mode],
	);
	const selectedModel =
		availableModels.find((model) => model.id === modelId) ??
		availableModels[0] ??
		null;
	const billingModel = selectedModel;

	// The catalogue arrives asynchronously and differs per mode, so re-validate
	// the selection whenever either changes.
	useEffect(() => {
		if (availableModels.length === 0) return;
		if (!availableModels.some((model) => model.id === modelId)) {
			setModelId(availableModels[0].id);
		}
	}, [availableModels, modelId]);

	const proLocked =
		billingModel?.requiresPro === true &&
		billing.plan !== "pro" &&
		!billing.granted.includes(billingModel.id);
	const isStoryboard = storyboardEnabled;
	const isImageStoryboard = mode === "image-to-video" && isStoryboard;
	const totalShotSeconds = shots.reduce((sum, shot) => sum + shot.duration, 0);
	const [insufficient, setInsufficient] = useState<{
		cost: number;
		balance: number;
	} | null>(null);

	/** Estimated points for the current single-generation settings. */
	const estimate =
		billingModel && typeof duration === "number"
			? estimateCost({
					model: billingModel,
					resolution,
					seconds: duration,
				})
			: null;

	/**
	 * Runs one generation and keeps the UI honest about its cost. The charge is
	 * the server's: it froze the estimate when the job was submitted, so success
	 * only needs the balance refreshed. A refusal — no credits, Pro-only, over
	 * the model's daily cap — comes back as a code and is answered here.
	 */


	const handleModeChange = (nextMode: string) => {
		// The effect above re-selects a valid model for the new mode.
		setMode(nextMode as VideoGenMode);
	};

	const handleImagePick = async (file: File | undefined) => {
		if (!file) return;

		const errorKey = validateImageFile(file);
		if (errorKey) {
			toast.error(t[errorKey]);
			return;
		}

		const dataUrl = await readImageAsDataUrl({ file });
		if (!dataUrl) {
			toast.error(t["ai_video.image_read_failed"]);
			return;
		}

		setImageDataUrl(dataUrl);
		setImageName(file.name);
		// An uploaded file has no library asset behind it to scrub.
		setSingleSourceAsset(null);
	};

	/** Reads a picked start frame for one storyboard shot. */
	const handleShotImagePick = async (file: File | undefined) => {
		if (!file || !pendingImageShotId) return;

		const errorKey = validateImageFile(file);
		if (errorKey) {
			toast.error(t[errorKey]);
			return;
		}

		const dataUrl = await readImageAsDataUrl({ file });
		if (!dataUrl) {
			toast.error(t["ai_video.image_read_failed"]);
			return;
		}

		updateShot({
			id: pendingImageShotId,
			changes: {
				imageDataUrl: dataUrl,
				imageName: file.name,
				sourceAsset: undefined,
			},
		});
	};

	const openShotImagePicker = ({ id }: { id: string }) => {
		setPendingImageShotId(id);
		shotImageInputRef.current?.click();
	};

	/**
	 * Applies a confirmed library pick to whichever target opened the dialog:
	 * the single reference image or one storyboard shot. Selection is fixed at
	 * pick time — a dataURL is stored, never an asset reference, so deleting
	 * the asset afterwards cannot affect an already-chosen frame.
	 */
	const applyPickedImage = ({
		dataUrl,
		name,
		target,
	}: {
		dataUrl: string;
		name: string;
		target: "single" | string;
	}) => {
		if (target === "single") {
			setImageDataUrl(dataUrl);
			setImageName(name);
			return;
		}
		updateShot({
			id: target,
			changes: { imageDataUrl: dataUrl, imageName: name },
		});
	};

	const handleLibraryPick = async ({
		asset,
		target,
	}: {
		asset: MediaAsset;
		target: "single" | string;
	}) => {
		setPickerTarget(null);
		if (asset.type === "video") {
			// The cover frame is already a dataURL generated at import time.
			if (!asset.thumbnailUrl) {
				toast.error(t["ai_video.picker_no_preview"]);
				return;
			}
			applyPickedImage({
				dataUrl: asset.thumbnailUrl,
				name: `${asset.name} · ${t["ai_video.picker_cover_badge"]}`,
				target,
			});
			if (target === "single") {
				setSingleSourceAsset(asset);
			} else {
				updateShot({ id: target, changes: { sourceAsset: asset } });
			}
			return;
		}

		// Image assets take the exact same validation and reading path as an
		// uploaded file, so size/type rules stay in one place.
		const errorKey = validateImageFile(asset.file);
		if (errorKey) {
			toast.error(t[errorKey]);
			return;
		}
		const dataUrl = await readImageAsDataUrl({ file: asset.file });
		if (!dataUrl) {
			toast.error(t["ai_video.image_read_failed"]);
			return;
		}
		applyPickedImage({ dataUrl, name: asset.name, target });
		if (target === "single") {
			setSingleSourceAsset(null);
		} else {
			updateShot({ id: target, changes: { sourceAsset: undefined } });
		}
	};

	/** Applies a confirmed frame-pick to whichever target opened the dialog. */
	const handleFramePick = ({
		dataUrl,
		timeLabel,
		target,
	}: {
		dataUrl: string;
		timeLabel: string;
		target: "single" | string;
	}) => {
		setFrameTarget(null);
		const sourceAsset =
			target === "single"
				? singleSourceAsset
				: shots.find((shot) => shot.id === target)?.sourceAsset;
		if (!sourceAsset) return;
		applyPickedImage({
			dataUrl,
			name: `${sourceAsset.name} · ${timeLabel}`,
			target,
		});
	};

	const updateShot = ({
		id,
		changes,
	}: {
		id: string;
		changes: Partial<Omit<Shot, "id">>;
	}) => {
		setShots((current) =>
			current.map((shot) => (shot.id === id ? { ...shot, ...changes } : shot)),
		);
	};

	const removeShot = ({ id }: { id: string }) => {
		if (shots.length <= 1) {
			toast.error(t["ai_video.storyboard_min"]);
			return;
		}
		setShots((current) => current.filter((shot) => shot.id !== id));
	};

	/**
	 * 提交到后台任务队列。UI 只负责发起与即时反馈；轮询、渠道回退、结算退款、
	 * 入库与状态展示全部由 TaskQueueProvider / 服务端接管。
	 */
	const MAX_CONCURRENT_TASKS = 3;

	const runSubmission = async ({
		run,
	}: {
		run: () => Promise<void>;
	}): Promise<boolean> => {
		try {
			await run();
			await billing.refreshBalance();
			return true;
		} catch (error) {
			if (!(error instanceof Error) || !isRecord(error)) {
				throw error;
			}
			const code = typeof error.code === "string" ? error.code : undefined;
			const cost = typeof error.cost === "number" ? error.cost : undefined;
			const balance =
				typeof error.balance === "number" ? error.balance : undefined;
			if (code === "insufficient") {
				setInsufficient({ cost: cost ?? 0, balance: balance ?? 0 });
				return false;
			}
			if (code) {
				const key = REFUSAL_KEY[code];
				if (key) {
					toast.error(t[key]);
					return false;
				}
			}
			throw error;
		}
	};

	const handleGenerate = async () => {
		if (!activeProject) {
			toast.error(t["ai_video.no_project"]);
			return;
		}
		if (mode === "image-to-video" && !isStoryboard && !imageDataUrl) {
			toast.error(t["ai_video.no_image"]);
			return;
		}
		if (mode === "text-to-video" && !isStoryboard && !prompt.trim()) {
			toast.error(t["ai_video.no_prompt"]);
			return;
		}
		if (taskQueue.activeCount >= MAX_CONCURRENT_TASKS) {
			toast.error(t["task_queue.limit_reached"]);
			return;
		}

		setIsGenerating(true);
		setProgress("");

		try {
			if (isStoryboard) {
				const batchId = generateUUID();
				let submitted = 0;
				for (let index = 0; index < shots.length; index++) {
					const shot = shots[index];
					setProgress(
						t["task_queue.submitting_shot"]
							.replace("{index}", String(index + 1))
							.replace("{total}", String(shots.length)),
					);
					const shotPrompt = isImageStoryboard
						? shot.prompt.trim() || t["ai_video.image_default_prompt"]
						: shot.prompt.trim();
					const ran = await runSubmission({
						run: async () => {
							await taskQueue.submitVideo({
								modelId: selectedModel?.id ?? "",
								prompt: applyCameraMovement({
									prompt: shotPrompt,
									movement: cameraMovement,
								}),
								duration: shot.duration,
								resolution,
								aspectRatio,
								generateAudio: selectedModel?.supportsAudio
									? generateAudio
									: false,
								imageUrl: isImageStoryboard
									? (shot.imageDataUrl ?? undefined)
									: undefined,
								batchId,
								batchIndex: index,
							});
						},
					});
					if (!ran) {
						return; // refused — the dialog or toast is already up
					}
					submitted += 1;
				}
				toast.success(
					t["task_queue.batch_submitted"].replace("{count}", String(submitted)),
				);
			} else {
				const basePrompt =
					mode === "image-to-video" ? motionPrompt.trim() : prompt.trim();
				const ran = await runSubmission({
					run: async () => {
						await taskQueue.submitVideo({
							modelId: selectedModel?.id ?? "",
							prompt: applyCameraMovement({
								// Ark rejects an empty prompt, so an image-only run still
								// needs an instruction the model can act on.
								prompt: basePrompt || t["ai_video.image_default_prompt"],
								movement: cameraMovement,
							}),
							duration,
							resolution,
							aspectRatio,
							generateAudio: selectedModel?.supportsAudio
								? generateAudio
								: false,
							imageUrl:
								mode === "image-to-video"
									? (imageDataUrl ?? undefined)
									: undefined,
						});
					},
				});
				if (!ran) {
					return; // refused — the dialog or toast is already up
				}
				toast.success(t["task_queue.toast_submitted"]);
				if (mode === "image-to-video") {
					setMotionPrompt("");
				} else {
					setPrompt("");
				}
			}
		} catch (error) {
			console.error("视频生成失败:", error);
			toast.error(t["ai_video.failed"], {
				description:
					error instanceof Error ? error.message : t["toast.please_try_again"],
			});
		} finally {
			setIsGenerating(false);
			setProgress("");
		}
	};

	const frameAsset =
		frameTarget === null
			? null
			: frameTarget === "single"
				? singleSourceAsset
				: (shots.find((shot) => shot.id === frameTarget)?.sourceAsset ?? null);


	const isGenerateDisabled =
		isGenerating ||
		assistBusy ||
		taskQueue.activeCount >= 3 ||
		proLocked ||
		// The catalogue loads asynchronously; nothing to run until it lands.
		!selectedModel ||
		(mode === "image-to-video" && !isStoryboard && !imageDataUrl) ||
		(mode === "text-to-video" && !isStoryboard && !prompt.trim());

	const generateLabel = isGenerating
		? progress || t["ai_video.generating"]
		: proLocked
			? t["model.pro_locked"]
			: isStoryboard
				? t["ai_video.storyboard_generate"]
						.replace("{count}", String(shots.length))
						.replace("{duration}", String(totalShotSeconds))
				: t["ai_video.generate"];

	const estimateLine =
		billing.signedIn && billingModel ? (
			<p className="text-muted-foreground text-xs leading-relaxed">
				{billingModel.kind === "local"
					? t["billing.estimate_free"]
					: estimate != null
						? `${t["billing.estimate"].replace("{count}", String(estimate))} · ${t["billing.estimate_note"]}`
						: t["billing.estimate_note"]}
			</p>
		) : null;

	const modelDescription = selectedModel
		? resolveModelDescription(t, selectedModel)
		: null;

	const modelSelect = (
		<div className="flex flex-col gap-1.5">
			<Label htmlFor="ai-video-model">{t["ai_video.model_label"]}</Label>
			{availableModels.length === 0 ? (
				<p className="text-muted-foreground text-xs">
					{billing.loading ? "…" : t["ai_video.no_models"]}
				</p>
			) : (
				<>
					<select
						id="ai-video-model"
						value={selectedModel?.id ?? ""}
						onChange={(e) => setModelId(e.target.value)}
						className={SELECT_CLASSES}
						disabled={isGenerating}
					>
						{availableModels.map((model) => (
							<option key={model.id} value={model.id}>
								{resolveModelLabel(t, model)}
							</option>
						))}
					</select>
					{modelDescription && (
						<p className="text-muted-foreground text-xs leading-relaxed">
							{modelDescription}
						</p>
					)}
				</>
			)}
		</div>
	);

	const resolutionSelect = (
		<div className="flex flex-col gap-1.5">
			<Label>{t["ai_video.resolution"]}</Label>
			<select
				value={resolution}
				onChange={(e) => setResolution(e.target.value as Resolution)}
				className={SELECT_CLASSES}
				disabled={isGenerating}
			>
				{RESOLUTIONS.map((r) => (
					<option key={r.value} value={r.value}>
						{r.label}（{r.price}）
					</option>
				))}
			</select>
		</div>
	);

	const aspectRatioSelect = (
		<div className="flex flex-col gap-1.5">
			<Label>{t["ai_video.aspect_ratio"]}</Label>
			<select
				value={aspectRatio}
				onChange={(e) => setAspectRatio(e.target.value as AspectRatio)}
				className={SELECT_CLASSES}
				disabled={isGenerating}
			>
				{ASPECT_RATIOS.map((a) => (
					<option key={a.value} value={a.value}>
						{t[a.labelKey]}
					</option>
				))}
			</select>
		</div>
	);

	const audioToggle = selectedModel?.supportsAudio ? (
		<div className="flex items-center gap-2">
			<input
				id="ai-video-audio"
				type="checkbox"
				checked={generateAudio}
				onChange={(e) => setGenerateAudio(e.target.checked)}
				disabled={isGenerating}
				className="size-4 rounded"
			/>
			<Label htmlFor="ai-video-audio" className="cursor-pointer text-sm">
				{t["ai_video.generate_audio_label"]}
			</Label>
		</div>
	) : null;

	const advancedSection = (
		<Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
			<CollapsibleTrigger className="bg-accent hover:bg-accent/70 flex w-full cursor-pointer items-center justify-between rounded-md border px-3 py-2 text-sm font-medium">
				<span>{t["ai_video.advanced"]}</span>
				<HugeiconsIcon
					icon={ArrowDown01Icon}
					className={`size-4 transition-transform ${advancedOpen ? "rotate-180" : ""}`}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent className="flex flex-col gap-4 rounded-b-md border border-t-0 p-3">
				<div className="flex flex-col gap-1.5">
					<Label>{t["ai_video.camera_movement"]}</Label>
					<select
						value={cameraMovement}
						onChange={(e) =>
							setCameraMovement(e.target.value as CameraMovement)
						}
						className={SELECT_CLASSES}
						disabled={isGenerating}
					>
						{CAMERA_MOVEMENTS.map((movement) => (
							<option key={movement.value} value={movement.value}>
								{t[movement.labelKey]}
							</option>
						))}
					</select>
					<p className="text-muted-foreground text-xs leading-relaxed">
						{t["ai_video.camera_hint"]}
					</p>
				</div>

				<div className="flex flex-col gap-3">
					<div className="flex items-center gap-2">
						<input
							id="ai-video-storyboard"
							type="checkbox"
							checked={storyboardEnabled}
							onChange={(e) => setStoryboardEnabled(e.target.checked)}
							disabled={isGenerating}
							className="size-4 rounded"
						/>
						<Label
							htmlFor="ai-video-storyboard"
							className="cursor-pointer text-sm font-medium"
						>
							{t["ai_video.storyboard_label"]}
						</Label>
					</div>
					<p className="text-muted-foreground text-xs leading-relaxed">
						{t["ai_video.storyboard_hint"]}
					</p>

					<input
						ref={shotImageInputRef}
						type="file"
						accept={ACCEPTED_IMAGE_TYPES.join(",")}
						className="hidden"
						onChange={(e) => {
							void handleShotImagePick(e.target.files?.[0]);
							// Reset so re-picking the same file still fires onChange.
							e.target.value = "";
						}}
					/>

					{storyboardEnabled && (
						<div className="flex flex-col gap-2">
							{shots.map((shot, index) => (
								<div
									key={shot.id}
									className="bg-background flex items-start gap-2 rounded-md border p-2"
								>
									<div className="bg-secondary text-secondary-foreground flex size-7 shrink-0 items-center justify-center rounded text-xs font-semibold">
										{index + 1}
									</div>
									<div className="flex min-w-0 flex-1 flex-col gap-2">
										{isImageStoryboard &&
											(shot.imageDataUrl ? (
												<div className="flex items-center gap-2">
													{/* eslint-disable-next-line @next/next/no-img-element */}
													<img
														src={shot.imageDataUrl}
														alt={shot.imageName ?? ""}
														className="bg-accent h-12 w-20 rounded border object-contain"
													/>
													<Button
														variant="outline"
														size="sm"
														onClick={() => setPickerTarget(shot.id)}
														disabled={isGenerating}
													>
														{t["ai_video.image_pick_library"]}
													</Button>
													{shot.sourceAsset?.type === "video" && (
														<Button
															variant="outline"
															size="sm"
															onClick={() => setFrameTarget(shot.id)}
															disabled={isGenerating}
														>
															{t["ai_video.frame_action"]}
														</Button>
													)}
													<Button
														variant="outline"
														size="sm"
														onClick={() => openShotImagePicker({ id: shot.id })}
														disabled={isGenerating}
													>
														{t["ai_video.storyboard_shot_replace_image"]}
													</Button>
													<Button
														variant="text"
														size="sm"
														className="text-muted-foreground hover:text-destructive !opacity-100"
														onClick={() =>
															updateShot({
																id: shot.id,
																changes: {
																	imageDataUrl: undefined,
																	imageName: undefined,
																	sourceAsset: undefined,
																},
															})
														}
														disabled={isGenerating}
													>
														{t["ai_video.storyboard_shot_remove_image"]}
													</Button>
												</div>
											) : (
												<div className="flex gap-2">
													<Button
														variant="outline"
														size="sm"
														className="w-full border-dashed"
														onClick={() => setPickerTarget(shot.id)}
														disabled={isGenerating}
													>
														{t["ai_video.image_pick_library"]}
													</Button>
													<Button
														variant="outline"
														size="sm"
														className="w-full border-dashed"
														onClick={() => openShotImagePicker({ id: shot.id })}
														disabled={isGenerating}
													>
														<HugeiconsIcon icon={ImageAdd02Icon} />
														{t["ai_video.storyboard_shot_add_image"]}
													</Button>
												</div>
											))}
										<input
											type="text"
											value={shot.prompt}
											onChange={(e) =>
												updateShot({
													id: shot.id,
													changes: { prompt: e.target.value },
												})
											}
											placeholder={t["ai_video.storyboard_shot_placeholder"]}
											disabled={isGenerating}
											className="h-8 w-full rounded border bg-transparent px-2 text-sm"
										/>
										<div className="flex items-center gap-2">
											<select
												value={shot.duration}
												onChange={(e) =>
													updateShot({
														id: shot.id,
														changes: {
															duration: Number(e.target.value) as ShotDuration,
														},
													})
												}
												disabled={isGenerating}
												className="h-7 rounded border bg-transparent px-2 text-xs"
											>
												{SHOT_DURATIONS.map((seconds) => (
													<option key={seconds} value={seconds}>
														{seconds} {t["common.seconds"]}
													</option>
												))}
											</select>
											<Button
												variant="text"
												size="sm"
												className="text-muted-foreground hover:text-destructive h-7 !opacity-100"
												onClick={() => removeShot({ id: shot.id })}
												disabled={isGenerating}
											>
												{t["ai_video.storyboard_remove"]}
											</Button>
										</div>
									</div>
								</div>
							))}

							<Button
								variant="outline"
								className="w-full border-dashed"
								onClick={() =>
									setShots((current) => [...current, createShot()])
								}
								disabled={isGenerating}
							>
								<HugeiconsIcon icon={PlusSignIcon} />
								{t["ai_video.storyboard_add"]}
							</Button>

							<p className="text-muted-foreground text-xs leading-relaxed">
								{t["ai_video.storyboard_transition_hint"]}
							</p>
						</div>
					)}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);

	return (
		<PanelView
			title={t["tab.ai_video"]}
			actions={
				billing.signedIn ? (
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							className="hover:bg-accent relative flex items-center gap-1 rounded-md px-2 py-1 text-xs"
							onClick={() => setActiveTab("task")}
						>
							{t["task_queue.entry"]}
							{taskQueue.activeCount > 0 && (
								<span className="bg-primary text-primary-foreground absolute -top-1 -right-1.5 min-w-4 rounded-full px-1 text-[10px] leading-4 font-semibold">
									{taskQueue.activeCount}
								</span>
							)}
						</button>
						<BalanceChip
							balance={billing.balance}
							frozen={billing.frozen}
							onRedeemed={billing.refreshBalance}
						/>
					</div>
				) : undefined
			}
		>
			<Tabs
				value={mode}
				onValueChange={handleModeChange}
				variant="underline"
				className="flex flex-col"
			>
				<TabsList>
					<TabsTrigger value="text-to-video" disabled={isGenerating}>
						{t["ai_video.tab_text"]}
					</TabsTrigger>
					<TabsTrigger value="image-to-video" disabled={isGenerating}>
						{t["ai_video.tab_image"]}
					</TabsTrigger>
				</TabsList>

				<TabsContent value="text-to-video" className="mt-0 px-0">
					<div className="flex flex-col gap-4 p-3">
						{modelSelect}

						{!isStoryboard && (
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between">
									<Label htmlFor="ai-video-prompt">
										{t["ai_video.prompt_label"]}
									</Label>
									<PromptAssistButton
										target="t2v"
										value={prompt}
										onChangeValue={setPrompt}
										disabled={isGenerating}
										onBusyChange={setAssistBusy}
									/>
								</div>
								<textarea
									id="ai-video-prompt"
									className="min-h-[100px] w-full resize-y rounded-md border bg-background px-3 py-2 text-sm"
									placeholder={t["ai_video.prompt_placeholder"]}
									value={prompt}
									onChange={(e) => setPrompt(e.target.value)}
									rows={4}
									disabled={isGenerating || assistBusy}
								/>
							</div>
						)}

						{!isStoryboard && (
							<div className="flex flex-col gap-1.5">
								<Label>{t["ai_video.duration"]}</Label>
								<select
									value={String(duration)}
									onChange={(e) =>
										setDuration(
											e.target.value === "auto"
												? "auto"
												: (Number(e.target.value) as Duration),
										)
									}
									className={SELECT_CLASSES}
									disabled={isGenerating}
								>
									{DURATIONS.filter(
										(d) =>
											d === "auto" ||
											!selectedModel ||
											d <= selectedModel.maxDuration,
									).map((d) => (
										<option key={String(d)} value={String(d)}>
											{d === "auto"
												? t["ai_video.duration_auto"]
												: `${d} ${t["common.seconds"]}`}
										</option>
									))}
								</select>
							</div>
						)}

						{resolutionSelect}
						{aspectRatioSelect}
						{audioToggle}
						{advancedSection}

						{estimateLine}

						<Button
							onClick={handleGenerate}
							disabled={isGenerateDisabled}
							className="w-full"
						>
							{generateLabel}
						</Button>

						<p className="text-muted-foreground text-xs leading-relaxed">
							{t["ai_video.provider_primary"]}
							{t["ai_video.provider_ark"]} → {t["ai_video.provider_fallback"]}
							{t["ai_video.provider_atlas"]} →{" "}
							{t["ai_video.provider_wavespeed"]}
							{t["ai_video.hint"]}
						</p>
					</div>
				</TabsContent>

				<TabsContent value="image-to-video" className="mt-0 px-0">
					<div className="flex flex-col gap-4 p-3">
						{modelSelect}

						{!isStoryboard && (
							<>
								<div className="flex flex-col gap-1.5">
									<Label>{t["ai_video.image_label"]}</Label>
									<input
										ref={imageInputRef}
										type="file"
										accept={ACCEPTED_IMAGE_TYPES.join(",")}
										className="hidden"
										onChange={(e) => {
											void handleImagePick(e.target.files?.[0]);
											// Reset so re-picking the same file still fires onChange.
											e.target.value = "";
										}}
									/>

									{imageDataUrl ? (
										<div className="flex flex-col gap-2">
											<div className="bg-accent relative overflow-hidden rounded-md border">
												{/* eslint-disable-next-line @next/next/no-img-element */}
												<img
													src={imageDataUrl}
													alt={imageName}
													className="max-h-40 w-full object-contain"
												/>
											</div>
											<div className="flex items-center gap-2">
												<Button
													variant="outline"
													size="sm"
													onClick={() => setPickerTarget("single")}
													disabled={isGenerating}
												>
													{t["ai_video.image_pick_library"]}
												</Button>
												{singleSourceAsset?.type === "video" && (
													<Button
														variant="outline"
														size="sm"
														onClick={() => setFrameTarget("single")}
														disabled={isGenerating}
													>
														{t["ai_video.frame_action"]}
													</Button>
												)}
												<Button
													variant="outline"
													size="sm"
													onClick={() => imageInputRef.current?.click()}
													disabled={isGenerating}
												>
													{t["ai_video.image_replace"]}
												</Button>
												<Button
													variant="text"
													size="sm"
													className="text-muted-foreground hover:text-destructive !opacity-100"
													onClick={() => {
														setImageDataUrl(null);
														setImageName("");
														setSingleSourceAsset(null);
													}}
													disabled={isGenerating}
												>
													{t["ai_video.image_remove"]}
												</Button>
											</div>
										</div>
									) : (
										<div className="flex gap-2">
											<button
												type="button"
												onClick={() => setPickerTarget("single")}
												disabled={isGenerating}
												className="hover:border-primary border-primary/60 bg-primary/5 hover:bg-primary/10 flex flex-1 flex-col items-center gap-1.5 rounded-md border border-dashed px-3 py-5 transition-colors"
											>
												<HugeiconsIcon
													icon={ImageAdd02Icon}
													className="text-primary size-6"
												/>
												<span className="text-foreground text-xs font-medium">
													{t["ai_video.image_pick_library"]}
												</span>
												<span className="text-muted-foreground text-[11px]">
													{t["ai_video.picker_cover_badge"]}
												</span>
											</button>
											<button
												type="button"
												onClick={() => imageInputRef.current?.click()}
												disabled={isGenerating}
												className="hover:border-primary hover:bg-secondary/40 flex flex-1 flex-col items-center gap-1.5 rounded-md border border-dashed px-3 py-5 transition-colors"
											>
												<HugeiconsIcon
													icon={ImageAdd02Icon}
													className="text-muted-foreground size-6"
												/>
												<span className="text-muted-foreground text-xs">
													{t["ai_video.image_upload_cta"]}
												</span>
												<span className="text-muted-foreground text-[11px]">
													{t["ai_video.image_upload_hint"]}
												</span>
											</button>
										</div>
									)}
								</div>

								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between">
										<Label htmlFor="ai-video-motion">
											{t["ai_video.motion_prompt_label"]}
										</Label>
										<PromptAssistButton
											target="motion"
											value={motionPrompt}
											onChangeValue={setMotionPrompt}
											disabled={isGenerating}
											context={prompt}
											onBusyChange={setAssistBusy}
										/>
									</div>
									<textarea
										id="ai-video-motion"
										className="min-h-[72px] w-full resize-y rounded-md border bg-background px-3 py-2 text-sm"
										placeholder={t["ai_video.motion_prompt_placeholder"]}
										value={motionPrompt}
										onChange={(e) => setMotionPrompt(e.target.value)}
										rows={3}
										disabled={isGenerating || assistBusy}
									/>
									<p className="text-muted-foreground text-xs leading-relaxed">
										{t["ai_video.motion_prompt_hint"]}
									</p>
								</div>

								<div className="flex flex-col gap-1.5">
									<Label>{t["ai_video.duration"]}</Label>
									<select
										value={String(duration)}
										onChange={(e) =>
											setDuration(
												e.target.value === "auto"
													? "auto"
													: (Number(e.target.value) as Duration),
											)
										}
										className={SELECT_CLASSES}
										disabled={isGenerating}
									>
										{DURATIONS.filter(
											(d) =>
												d === "auto" ||
												!selectedModel ||
												d <= selectedModel.maxDuration,
										).map((d) => (
											<option key={String(d)} value={String(d)}>
												{d === "auto"
													? t["ai_video.duration_auto"]
													: `${d} ${t["common.seconds"]}`}
											</option>
										))}
									</select>
								</div>
							</>
						)}

						{resolutionSelect}
						{aspectRatioSelect}
						{audioToggle}
						{advancedSection}

						{estimateLine}

						<Button
							onClick={handleGenerate}
							disabled={isGenerateDisabled}
							className="w-full"
						>
							{generateLabel}
						</Button>

						<p className="text-muted-foreground text-xs leading-relaxed">
							{t["ai_video.image_only_ark"]}
						</p>
					</div>
				</TabsContent>
			</Tabs>

			<AiVideoMediaPickerDialog
				open={pickerTarget !== null}
				assets={pickerAssets}
				maxImageBytes={MAX_IMAGE_BYTES}
				onClose={() => setPickerTarget(null)}
				onConfirm={({ asset }) => {
					const target = pickerTarget;
					if (target) void handleLibraryPick({ asset, target });
				}}
				onLocalUpload={() => {
					const target = pickerTarget;
					setPickerTarget(null);
					if (target === "single") {
						imageInputRef.current?.click();
						return;
					}
					if (target) {
						setPendingImageShotId(target);
						shotImageInputRef.current?.click();
					}
				}}
			/>

			{frameAsset && (
				<AiVideoFramePickerDialog
					open
					asset={frameAsset}
					onClose={() => setFrameTarget(null)}
					onConfirm={({ dataUrl, timeLabel }) => {
						const target = frameTarget;
						if (target) {
							handleFramePick({ dataUrl, timeLabel, target });
						}
					}}
				/>
			)}

			{insufficient && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
					onClick={(event) => {
						// Close only for clicks on the backdrop itself, not the panel.
						if (event.target === event.currentTarget) setInsufficient(null);
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter" || event.key === " ")
							setInsufficient(null);
					}}
					role="button"
					tabIndex={0}
				>
					<div className="bg-card border-border mx-4 w-full max-w-xs rounded-xl border p-4">
						<h3 className="mb-1 text-sm font-semibold">
							{t["billing.insufficient"]}
						</h3>
						<p className="text-muted-foreground mb-3 text-xs">
							{t["billing.insufficient_body"]
								.replace("{estimate}", String(insufficient.cost))
								.replace("{balance}", String(insufficient.balance))}
						</p>
						<RedeemForm
							onDone={() => {
								setInsufficient(null);
								void billing.refreshBalance();
							}}
						/>
						<button
							type="button"
							onClick={() => setInsufficient(null)}
							className="text-muted-foreground hover:text-foreground mt-2 w-full text-center text-xs"
						>
							{t["common.cancel"]}
						</button>
					</div>
				</div>
			)}
		</PanelView>
	);
}
