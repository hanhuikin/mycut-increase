"use client";

/**
 * 生图任务的预览图持久化。
 *
 * 生成结果本身只落浏览器侧素材库（OPFS），服务端任务行只有元数据。于是
 * 「任务 id → 素材 id」的本地映射一旦丢失（换浏览器、清缓存、任务来自
 * 接口直调），任务详情就只剩一行参数。这里把结果压成小尺寸 WebP 随任务
 * 存到服务端，作为详情页缩略图/预览的兜底；原图仍以本地素材为准。
 *
 * 只是锦上添花：压缩或上传失败都不影响生图本身。
 */

/** 预览长边；生图结果的常见边长为 1024，再大也够全屏预览。 */
const MAX_EDGE = 1024;
/** WebP 质量：1024px 下通常几十 KB，远小于原图。 */
const QUALITY = 0.72;
/** 与生图接口的单次张数上限一致。 */
const MAX_THUMBNAILS = 4;

function blobToDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(new Error("读取缩略图失败"));
		reader.readAsDataURL(blob);
	});
}

/**
 * File → 小尺寸 WebP data URL。失败返回 null（调用方跳过这张）。
 * 用 canvas 而不是服务端 sharp：部署目标是 Workers 运行时，原生模块不可用。
 */
async function fileToThumbnailDataUrl(file: File): Promise<string | null> {
	let bitmap: ImageBitmap | null = null;
	try {
		bitmap = await createImageBitmap(file);
		const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.drawImage(bitmap, 0, 0, width, height);
		const blob = await new Promise<Blob | null>((resolve) => {
			canvas.toBlob(resolve, "image/webp", QUALITY);
		});
		return blob ? await blobToDataUrl(blob) : null;
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

/**
 * 把本轮导入素材库的生成图压缩后存到任务行。fire-and-forget：
 * 调用方不需要等待，也不该因为缩略图失败而改变生图结果。
 */
export async function saveTaskImageThumbnails({
	taskId,
	files,
}: {
	taskId: string;
	files: File[];
}): Promise<void> {
	if (typeof document === "undefined" || files.length === 0) return;
	try {
		const thumbnails = (
			await Promise.all(
				files.slice(0, MAX_THUMBNAILS).map(fileToThumbnailDataUrl),
			)
		).filter((value): value is string => typeof value === "string");
		if (thumbnails.length === 0) return;
		await fetch(`/api/ai/tasks/${encodeURIComponent(taskId)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ imageThumbnails: thumbnails }),
		});
	} catch {
		// 任务详情少了兜底图而已，生图已成功，不打扰用户
	}
}
