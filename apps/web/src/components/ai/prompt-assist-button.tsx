"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AiMagicIcon, StopIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { LocaleKey } from "@/locale";
import { useLocale } from "@/locale/locale-context";
import type {
	PromptAssistRequest,
	PromptAssistTarget,
} from "@/services/ai/prompt-assist";
import {
	PromptAssistError,
	streamPromptAssist,
} from "@/services/ai/prompt-assist-client";
import { buildPromptDiff, type PromptDiffPart } from "./prompt-diff";
import { cn } from "@/utils/ui";

/**
 * 方案 A「一键增强」的 ✨ 入口：Label 行右侧一枚图标按钮。
 * 有草稿 → 点击流式改写；空草稿 → 小弹层收一句话主题。
 * 完成后以红删绿加的 diff 展示 3 秒，期间与之后都可撤销；失败行内提示 +
 * 重试，不打断表单流。
 */

type Phase =
	| { kind: "idle" }
	| { kind: "theme" }
	| { kind: "streaming" }
	| { kind: "diff" }
	| { kind: "settled" }
	| { kind: "error"; message: string };

const DIFF_SHOW_MS = 3000;

const ERROR_KEY_BY_CODE: Record<string, LocaleKey> = {
	unauthenticated: "ai_prompt.sign_in",
	no_llm_configured: "ai_prompt.unavailable",
	insufficient: "ai_prompt.insufficient",
	daily_limit: "ai_prompt.daily_limit",
	network: "ai_prompt.failed_network",
};

const EXAMPLES_KEY_BY_TARGET: Record<PromptAssistTarget, LocaleKey> = {
	t2i: "ai_prompt.examples_image",
	i2i: "ai_prompt.examples_image",
	t2v: "ai_prompt.examples_video",
	i2v: "ai_prompt.examples_video",
	motion: "ai_prompt.examples_video",
};

export function PromptAssistButton({
	target,
	value,
	onChangeValue,
	disabled = false,
	references,
	context,
	onBusyChange,
}: {
	target: PromptAssistTarget;
	value: string;
	onChangeValue: (next: string) => void;
	disabled?: boolean;
	/** 多图生图的参考图数量。 */
	references?: number;
	/** 主画面描述（motion 场景）。 */
	context?: string;
	/** 流式期间回调，供父级禁用生成按钮。 */
	onBusyChange?: (busy: boolean) => void;
}) {
	const { t, locale } = useLocale();
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [themeInput, setThemeInput] = useState("");
	const [diffParts, setDiffParts] = useState<PromptDiffPart[]>([]);
	const [errorMessage, setErrorMessage] = useState("");

	const abortRef = useRef<AbortController | null>(null);
	const originalRef = useRef("");
	/** 最近一次请求参数：供「重试 / 再来一版」复用。 */
	const lastRequestRef = useRef<{ draft?: string; theme?: string } | null>(
		null,
	);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** onDelta 的累积值。 */
	const streamedRef = useRef("");
	const themeInputRef = useRef<HTMLInputElement>(null);

	const streaming = phase.kind === "streaming";

	useEffect(() => {
		onBusyChange?.(streaming);
	}, [streaming, onBusyChange]);

	// 弹层打开时聚焦输入框（autoFocus 的 a11y 替代）
	useEffect(() => {
		if (phase.kind === "theme") themeInputRef.current?.focus();
	}, [phase.kind]);

	useEffect(
		() => () => {
			abortRef.current?.abort();
			if (timerRef.current) clearTimeout(timerRef.current);
		},
		[],
	);

	const restoreOriginal = useCallback(() => {
		onChangeValue(originalRef.current);
	}, [onChangeValue]);

	const start = useCallback(
		async (
			params: { draft?: string; theme?: string },
			/** 撤销基线：默认当前值；「再来一版」回退到最初草稿。 */
			baseline?: string,
		) => {
			lastRequestRef.current = params;
			originalRef.current = baseline ?? value;
			streamedRef.current = "";
			setDiffParts([]);
			setThemeInput("");
			setPhase({ kind: "streaming" });

			const controller = new AbortController();
			abortRef.current = controller;
			const finishSettled = (): void => {
				if (timerRef.current) clearTimeout(timerRef.current);
				setPhase({ kind: "settled" });
			};

			try {
				const request: PromptAssistRequest = {
					target,
					language: locale === "zh" ? "zh" : "en",
					...(params.draft ? { draft: params.draft } : {}),
					...(params.theme ? { theme: params.theme } : {}),
					...(references != null && references > 0
						? { references }
						: {}),
					...(context ? { context } : {}),
				};
				const finalText = await streamPromptAssist({
					request,
					signal: controller.signal,
					onDelta: (delta) => {
						// 直接写回父级 textarea，呈现打字机效果
						streamedRef.current += delta;
						onChangeValue(streamedRef.current);
					},
				});
				const applied = finalText || streamedRef.current;
				onChangeValue(applied);
				if (applied === originalRef.current) {
					finishSettled();
					return;
				}
				setDiffParts(
					buildPromptDiff({ before: originalRef.current, after: applied }),
				);
				setPhase({ kind: "diff" });
				if (timerRef.current) clearTimeout(timerRef.current);
				timerRef.current = setTimeout(finishSettled, DIFF_SHOW_MS);
			} catch (error) {
				if (controller.signal.aborted) {
					// 用户点了停止：保留已生成的部分，进入可撤销状态
					if (streamedRef.current.trim()) {
						setDiffParts(
							buildPromptDiff({
								before: originalRef.current,
								after: streamedRef.current,
							}),
						);
						setPhase({ kind: "settled" });
					} else {
						restoreOriginal();
						setPhase({ kind: "idle" });
					}
					return;
				}
				// 失败恢复原稿，行内提示 + 重试
				restoreOriginal();
				const code =
					error instanceof PromptAssistError ? error.code : "request_failed";
				const message =
					error instanceof PromptAssistError && code === "upstream"
						? error.message
						: "";
				setErrorMessage(
					message || t[ERROR_KEY_BY_CODE[code] ?? "ai_prompt.failed"],
				);
				setPhase({ kind: "error", message });
			} finally {
				abortRef.current = null;
			}
		},
		[
			context,
			locale,
			onChangeValue,
			references,
			restoreOriginal,
			t,
			target,
			value,
		],
	);

	const handleClick = (): void => {
		if (phase.kind === "streaming") {
			abortRef.current?.abort();
			return;
		}
		if (phase.kind === "theme") {
			setPhase({ kind: "idle" });
			return;
		}
		if (value.trim()) {
			void start({ draft: value });
		} else {
			setPhase({ kind: "theme" });
		}
	};

	const submitTheme = (): void => {
		const theme = themeInput.trim();
		if (!theme) return;
		void start({ theme });
	};

	const undo = (): void => {
		if (timerRef.current) clearTimeout(timerRef.current);
		restoreOriginal();
		setPhase({ kind: "idle" });
		setDiffParts([]);
	};

	/** 再来一版：草稿模式回退到最初草稿再生成，撤销基线也是最初草稿。 */
	const again = (): void => {
		const params = lastRequestRef.current ?? { draft: originalRef.current };
		void start(params, params.draft ?? originalRef.current);
	};

	const buttonLabel = streaming
		? t["ai_prompt.stop"]
		: t["ai_prompt.button_tooltip"];

	return (
		<span className="relative inline-flex shrink-0 items-center">
			<button
				type="button"
				aria-label={buttonLabel}
				title={buttonLabel}
				disabled={disabled && !streaming}
				onClick={handleClick}
				className={cn(
					// 亮黄色让「AI 增强」入口在表单里一眼可辨（用户指定）
					"text-yellow-400 hover:text-yellow-300 inline-flex h-5 w-5 items-center justify-center rounded transition-colors disabled:opacity-50",
					streaming && "text-primary",
				)}
			>
				<HugeiconsIcon
					icon={streaming ? StopIcon : AiMagicIcon}
					size={13}
					strokeWidth={1.8}
				/>
			</button>

			{phase.kind === "theme" && (
				<div className="bg-popover absolute right-0 top-full z-50 mt-1 w-[280px] rounded-lg border p-2 shadow-md">
					<p className="text-muted-foreground mb-1.5 text-[10px]">
						{t["ai_prompt.popover_title"]}
					</p>
					<input
						ref={themeInputRef}
						value={themeInput}
						placeholder={t["ai_prompt.popover_input_placeholder"]}
						className="border-border focus:ring-ring placeholder:text-muted-foreground/70 w-full rounded-md border bg-transparent px-2 py-1.5 text-[11px] outline-none"
						onChange={(event) => setThemeInput(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								submitTheme();
							} else if (event.key === "Escape") {
								setPhase({ kind: "idle" });
							}
						}}
					/>
					<div className="mt-1.5 flex flex-wrap gap-1">
						{t[EXAMPLES_KEY_BY_TARGET[target]].split(",").map((example) => (
								<button
									key={example}
									type="button"
									className="border-border text-muted-foreground hover:text-foreground rounded-full border px-2 py-0.5 text-[10px] transition-colors"
									onClick={() => setThemeInput(example)}
								>
									{example}
								</button>
							))}
					</div>
					<button
						type="button"
						disabled={!themeInput.trim()}
						className="bg-primary text-primary-foreground mt-2 w-full rounded-md py-1.5 text-[11px] font-semibold transition-opacity disabled:opacity-50"
						onClick={submitTheme}
					>
						{t["ai_prompt.popover_generate"]}
					</button>
				</div>
			)}

			{(phase.kind === "diff" || phase.kind === "settled") &&
				diffParts.length > 0 && (
					<div className="bg-popover absolute right-0 top-full z-50 mt-1 w-[300px] rounded-lg border p-2 text-left shadow-md">
						<div className="scrollbar-hidden max-h-[150px] overflow-y-auto text-[11px] leading-relaxed">
							{diffParts.map((part, index) => (
								<span
									key={index}
									className={
										part.type === "del"
											? "rounded bg-red-500/10 px-0.5 text-red-600 line-through dark:text-red-400"
											: part.type === "add"
												? "rounded bg-emerald-500/10 text-emerald-700 px-0.5 dark:text-emerald-400"
												: "text-muted-foreground"
									}
								>
									{part.text}
								</span>
							))}
						</div>
						<div className="text-muted-foreground mt-1.5 flex items-center gap-1.5 text-[10px]">
							<button
								type="button"
								className="hover:text-foreground inline-flex items-center gap-0.5 transition-colors"
								onClick={undo}
							>
								↺ {t["ai_prompt.undo"]}
							</button>
							<span aria-hidden>·</span>
							<button
								type="button"
								className="hover:text-foreground inline-flex items-center gap-0.5 transition-colors"
								onClick={again}
							>
								↻ {t["ai_prompt.again"]}
							</button>
							{phase.kind === "diff" && (
								<span className="ml-auto text-primary">
									{t["ai_prompt.applied"]}
								</span>
							)}
						</div>
					</div>
				)}

			{phase.kind === "error" && (
				<div className="bg-popover absolute right-0 top-full z-50 mt-1 w-[260px] rounded-lg border p-2 text-left shadow-md">
					<p className="text-destructive text-[11px] leading-relaxed">
						{errorMessage}
					</p>
					<div className="text-muted-foreground mt-1.5 flex items-center gap-1.5 text-[10px]">
						<button
							type="button"
							className="hover:text-foreground transition-colors"
							onClick={again}
						>
							{t["ai_prompt.retry"]}
						</button>
						<span aria-hidden>·</span>
						<button
							type="button"
							className="hover:text-foreground transition-colors"
							onClick={() => setPhase({ kind: "idle" })}
						>
							{t["ai_prompt.dismiss"]}
						</button>
					</div>
				</div>
			)}
		</span>
	);
}
