"use client";

import {
	resolveImageSize,
	type Img2ImgAspectRatio,
	type Img2ImgSizePreset,
} from "./img2img-store";

/**
 * 生图请求尺寸换算。
 *
 * 各家同步生图的尺寸约束取交集后的统一策略：
 * - Seedream（火山格式）：总像素 ≥ 921,600；
 * - GPT Image / SenseNova（OpenAI 格式）：每边 32 的倍数（GPT 要求 16 的
 *   倍数，SenseNova 要求 32），总像素 655,360～8,294,400，长短边比 ≤3:1；
 * - Gemini（Modelink 同步）：宽松，任意 WxH。
 * 于是：面积不足按比例放大，每边向上取 32 的倍数、≤1536。
 * 对话框的尺寸展示也走这里，保证「所见尺寸 = 实际提交尺寸」。
 */
export const MIN_IMAGE_PIXELS = 921_600;
const SIZE_STEP = 32;

export function resolveImageRequestSize({
	aspectRatio,
	sizePreset,
	customSize,
}: {
	aspectRatio: Img2ImgAspectRatio;
	sizePreset: Img2ImgSizePreset;
	customSize: { w: number; h: number } | null;
}): { w: number; h: number } {
	const base = resolveImageSize(aspectRatio, sizePreset, customSize);
	const round32 = (value: number) =>
		Math.min(1536, Math.ceil(value / SIZE_STEP) * SIZE_STEP);
	let w = round32(base.w);
	let h = round32(base.h);
	if (w * h < MIN_IMAGE_PIXELS) {
		const scale = Math.sqrt(MIN_IMAGE_PIXELS / (w * h));
		w = Math.min(1536, Math.ceil((w * scale) / SIZE_STEP) * SIZE_STEP);
		h = Math.min(1536, Math.ceil((h * scale) / SIZE_STEP) * SIZE_STEP);
	}
	return { w, h };
}
