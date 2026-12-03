"use client";

import type { PromptAssistRequest } from "@/services/ai/prompt-assist";

/**
 * 提示词辅助生成的浏览器端：POST SSE + 逐行解析。
 * 服务端事件：`{t:"delta",v}`（增量）、`{t:"done",v}`（全文）、`{t:"error",v}`。
 * 非 2xx 直接映射为带 code 的错误（客户端据此本地化提示）。
 */

export class PromptAssistError extends Error {
	code: string;
	constructor({ code, message }: { code: string; message: string }) {
		super(message);
		this.code = code;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export async function streamPromptAssist({
	request,
	signal,
	onDelta,
}: {
	request: PromptAssistRequest;
	signal: AbortSignal;
	onDelta: (delta: string) => void;
}): Promise<string> {
	let response: Response;
	try {
		response = await fetch("/api/ai/prompt-assist", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				...request,
				refId:
					typeof crypto !== "undefined" && "randomUUID" in crypto
						? crypto.randomUUID()
						: undefined,
			}),
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw new PromptAssistError({
			code: "network",
			message: "网络请求失败",
		});
	}

	if (!response.ok || !response.body) {
		let code = "request_failed";
		try {
			const parsed: unknown = await response.json();
			if (isRecord(parsed) && typeof parsed.error === "string") {
				code = parsed.error;
			}
		} catch {
			// keep the generic code
		}
		throw new PromptAssistError({ code, message: code });
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let finalText: string | null = null;

	const handleEvent = (line: string): void => {
		if (!line.startsWith("data:")) return;
		const payload = line.slice(5).trim();
		if (!payload) return;
		let event: { t?: string; v?: string };
		try {
			const parsed: unknown = JSON.parse(payload);
			if (!isRecord(parsed)) return;
			event = {
				t: typeof parsed.t === "string" ? parsed.t : undefined,
				v: typeof parsed.v === "string" ? parsed.v : undefined,
			};
		} catch {
			return;
		}
		if (event.t === "delta" && event.v) {
			onDelta(event.v);
		} else if (event.t === "done" && typeof event.v === "string") {
			finalText = event.v;
		} else if (event.t === "error") {
			throw new PromptAssistError({
				code: "upstream",
				message: event.v || "辅助生成失败",
			});
		}
	};

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) handleEvent(line.trim());
		}
		if (buffer.trim()) handleEvent(buffer.trim());
	} finally {
		reader.releaseLock();
	}

	if (finalText === null) {
		throw new PromptAssistError({ code: "incomplete", message: "辅助生成中断" });
	}
	return finalText;
}
