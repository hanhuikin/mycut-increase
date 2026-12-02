"use client";

/**
 * 生图任务 → 素材的本地映射。
 *
 * 同步生图返回的是 data URL（供应商只给 7 天临时链接或 b64），任务表里没有
 * 可渲染的图片地址；而素材文件由浏览器侧持久化（OPFS/IndexedDB）。所以把
 * 「任务 id → 素材 id」记在 localStorage，任务详情据此从素材库取缩略图。
 *
 * 只存 id，不存图片本身；素材被删或换项目时自然失效。
 */

const STORAGE_KEY = "mycut.image-task-assets";
/** 保留最近 N 条，超出丢弃最旧的（素材库才是真正的持久层）。 */
const MAX_ENTRIES = 200;

export interface ImageTaskAssets {
	projectId: string;
	assetIds: string[];
}

function parseEntries(raw: string): Record<string, ImageTaskAssets> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object") return {};
	const entries: Record<string, ImageTaskAssets> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (!value || typeof value !== "object") continue;
		if (
			!(
				"projectId" in value &&
				typeof value.projectId === "string" &&
				"assetIds" in value &&
				Array.isArray(value.assetIds)
			)
		) {
			continue;
		}
		entries[key] = {
			projectId: value.projectId,
			assetIds: value.assetIds.filter(
				(id: unknown): id is string => typeof id === "string",
			),
		};
	}
	return entries;
}

function readAll(): Record<string, ImageTaskAssets> {
	if (typeof window === "undefined") return {};
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		return raw ? parseEntries(raw) : {};
	} catch {
		return {};
	}
}

function writeAll(entries: Record<string, ImageTaskAssets>): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
	} catch {
		// 配额满 / 隐私模式：映射只是锦上添花，失败不影响生图
	}
}

export function rememberImageTaskAssets({
	taskId,
	projectId,
	assetIds,
}: {
	taskId: string;
	projectId: string;
	assetIds: string[];
}): void {
	if (typeof window === "undefined" || assetIds.length === 0) return;
	const entries = readAll();
	entries[taskId] = { projectId, assetIds };
	const keys = Object.keys(entries);
	// 对象保留插入顺序：删除最早写入的多余项
	for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
		delete entries[key];
	}
	writeAll(entries);
}

export function getImageTaskAssets(taskId: string): ImageTaskAssets | null {
	return readAll()[taskId] ?? null;
}
