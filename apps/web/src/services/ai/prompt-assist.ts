import type { ChatMessage } from "@/services/ai/protocols/types";

/**
 * 提示词辅助生成（方案 A「一键增强」）的共享定义与 system prompt 构建。
 * 服务端路由与客户端组件都从这里取目标类型；构建器是纯函数，可单测。
 */

export type PromptAssistTarget = "t2i" | "i2i" | "t2v" | "i2v" | "motion";

export const PROMPT_ASSIST_TARGETS: PromptAssistTarget[] = [
	"t2i",
	"i2i",
	"t2v",
	"i2v",
	"motion",
];

export function isPromptAssistTarget(
	value: unknown,
): value is PromptAssistTarget {
	return (
		typeof value === "string" &&
		(PROMPT_ASSIST_TARGETS as string[]).includes(value)
	);
}

export interface PromptAssistRequest {
	target: PromptAssistTarget;
	/** "zh" / "en"；提示词输出语言跟随站点语言。 */
	language: string;
	/** 已有草稿（✨ 直接改写）。 */
	draft?: string;
	/** 空草稿时的一句话主题（popover 提交）。 */
	theme?: string;
	/** 多图生图的参考图数量（@图1 为主参考）。 */
	references?: number;
	/** 主画面描述（motion 用，保证运动描述与主描述一致）。 */
	context?: string;
}

const MAX_DRAFT = 4000;
const MAX_THEME = 200;
const MAX_CONTEXT = 4000;

function clamp({ value, max }: { value: string | undefined; max: number }): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

const SYSTEM_PROMPTS: Record<PromptAssistTarget, { zh: string; en: string }> = {
	t2i: {
		zh: "你是专业的文生图提示词工程师。把用户的想法扩写成一段可直接用于文生图模型的中文提示词：写清主体与动作、场景与环境细节、构图与镜头、光线氛围、风格质感。只输出提示词正文本身，不要任何解释、前缀、引号或 Markdown；用逗号分隔要素，全段不超过 120 字。",
		en: "You are a professional text-to-image prompt engineer. Expand the user's idea into one ready-to-use English prompt for an image model: subject and action, scene details, composition and camera, lighting and mood, style and texture. Output ONLY the prompt text itself — no explanations, prefixes, quotes or Markdown. Separate elements with commas; keep it under 80 words.",
	},
	i2i: {
		zh: "你是专业的图生图提示词工程师。用户会提供若干参考图（@图1 为主参考）。把用户的想法扩写成一段可直接用于图生图模型的中文提示词：说明如何沿用参考图的主体特征、要改变或保留的部分，以及场景、构图、光线与风格。只输出提示词正文本身，不要解释、引号或 Markdown；保留用户已有的 @图N 标记，全段不超过 120 字。",
		en: "You are a professional image-to-image prompt engineer. The user provides reference images (@1 is the primary one). Expand the user's idea into one ready-to-use English prompt: how to keep the reference subjects consistent, what to keep or change, plus scene, composition, lighting and style. Output ONLY the prompt text — no explanations, quotes or Markdown. Preserve any @N markers the user wrote; keep it under 80 words.",
	},
	t2v: {
		zh: "你是专业的文生视频提示词工程师。把用户的想法扩写成一段可直接用于文生视频模型的中文提示词：主体与其动作、场景环境、运镜方式（推/拉/摇/移/跟）、时间与氛围。只输出提示词正文本身，不要解释、引号或 Markdown；一到两句话，全段不超过 100 字。",
		en: "You are a professional text-to-video prompt engineer. Expand the user's idea into one ready-to-use English prompt for a video model: subject and its motion, scene, camera movement (push/pull/pan/tracking), time of day and mood. Output ONLY the prompt text — no explanations, quotes or Markdown. One or two sentences, under 60 words.",
	},
	i2v: {
		zh: "你是专业的图生视频提示词工程师。用户会提供一张首帧画面。基于该首帧写出接下来的动态：主体如何运动、镜头如何运动、画面氛围如何变化。只输出提示词正文本身，不要解释、引号或 Markdown；一到两句话，全段不超过 80 字。",
		en: "You are a professional image-to-video prompt engineer. The user provides a start frame. Describe the motion that follows: how the subject moves, how the camera moves, how the mood evolves. Output ONLY the prompt text — no explanations, quotes or Markdown. One or two sentences, under 50 words.",
	},
	motion: {
		zh: "你是视频运动描述助手。针对给定画面写出运动描述：主体动作与镜头运动（推/拉/摇/移/跟），与主描述保持一致。只输出运动描述正文，不要解释、引号或 Markdown；一到两句话，全段不超过 40 字。",
		en: "You are a video motion-description assistant. Write the motion for the given shot: subject action and camera movement, consistent with the main description. Output ONLY the motion text — no explanations, quotes or Markdown. One or two sentences, under 30 words.",
	},
};

function buildUserMessage({
	target,
	language,
	draft,
	theme,
	references,
	context,
}: PromptAssistRequest): string {
	const parts: string[] = [];
	const zh = language === "zh";

	if (target === "i2i" && typeof references === "number" && references > 0) {
		parts.push(
			zh
				? `参考图共 ${references} 张，@图1 为主参考。`
				: `There are ${references} reference image(s); @1 is the primary one.`,
		);
	}
	if (target === "motion" && context) {
		parts.push(zh ? `主画面描述：${context}` : `Main description: ${context}`);
	}

	const idea = theme || draft;
	if (!idea) return parts.join("\n");

	if (theme && !draft) {
		parts.push(zh ? `想法：${theme}` : `Idea: ${theme}`);
	} else {
		parts.push(
			zh ? `把下面这段提示词优化：\n${idea}` : `Improve this prompt:\n${idea}`,
		);
	}
	return parts.join("\n");
}

/** 组装辅助生成的对话消息（system 按目标 + 语言，user 组合上下文）。 */
export function buildPromptAssistMessages(
	request: PromptAssistRequest,
): ChatMessage[] {
	const language = request.language === "zh" ? "zh" : "en";
	const prompts = SYSTEM_PROMPTS[request.target];
	const user = buildUserMessage({
		...request,
		draft: clamp({ value: request.draft, max: MAX_DRAFT }),
		theme: clamp({ value: request.theme, max: MAX_THEME }),
		context: clamp({ value: request.context, max: MAX_CONTEXT }),
	});

	const messages: ChatMessage[] = [
		{ role: "system", content: prompts[language] },
	];
	if (user) {
		messages.push({ role: "user", content: user });
	}
	return messages;
}
