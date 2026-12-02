"use client";

import type { LocaleKey } from "@/locale";

/**
 * 生图对话框的「模型」选项 = ai_models 里的系统模型 id（kind=tool，
 * image family），按 id 前缀分能力：`ai-tools-text2img*` 文生图、
 * `ai-tools-img2img*` 多图参考。管理员在模型配置/渠道里新增映射后，
 * billing 目录收录即自动出现在对话框，前端无需改代码。
 */

export interface ImageModelOption {
	id: string;
	/** billing 模型的展示名（DB label）。 */
	label: string;
	/** 可选的 i18n 覆盖；缺省用 DB label。 */
	labelKey?: LocaleKey;
}

/** 既有选项的 i18n 名（早期已翻译的三个）。 */
const LABEL_OVERRIDES: Record<string, LocaleKey> = {
	"ai-tools-text2img": "ai_t2i.model_seedream",
	"ai-tools-text2img-gemini": "ai_t2i.model_gemini",
	"ai-tools-img2img-multi": "ai_img2img.model_seedream_multi",
};

function deriveOptions(
	models: Map<string, { id: string; label: string }>,
	prefix: "ai-tools-text2img" | "ai-tools-img2img",
): ImageModelOption[] {
	return [...models.values()]
		.filter((model) => model.id.startsWith(prefix))
		.map((model) => ({
			id: model.id,
			label: model.label,
			labelKey: LABEL_OVERRIDES[model.id],
		}));
}

export function deriveText2ImgModelOptions(
	models: Map<string, { id: string; label: string }>,
): ImageModelOption[] {
	return deriveOptions(models, "ai-tools-text2img");
}

export function deriveImg2ImgModelOptions(
	models: Map<string, { id: string; label: string }>,
): ImageModelOption[] {
	return deriveOptions(models, "ai-tools-img2img");
}
