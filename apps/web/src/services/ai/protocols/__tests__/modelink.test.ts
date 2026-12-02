import { afterEach, describe, expect, test } from "bun:test";
import { encodeWav } from "@/services/transcription/cloud";
import { modelinkProtocol } from "../modelink";

/**
 * Modelink ASR parsing: Qwen returns a single coarse `segment` for a whole
 * request but precise per-token `words`, so the protocol must rebuild readable
 * caption lines from the tokens — and keep CJK joined while spacing Latin.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function mockPayload(payload: unknown): void {
	Object.defineProperty(globalThis, "fetch", {
		configurable: true,
		writable: true,
		value: async () =>
			new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	});
}

async function runTranscribe() {
	const transcribe = modelinkProtocol.transcribe;
	if (!transcribe) throw new Error("modelink transcribe is missing");
	return await transcribe({
		model: "qwen/qwen-audio-3.0-asr-flash",
		apiKey: "test-key",
		baseUrl: "https://example.test/v1",
		audio: new Uint8Array([1, 2, 3]),
		durationSeconds: 5,
		sampleRate: 16_000,
		language: "zh",
	});
}

describe("Modelink 语音转写", () => {
	test("优先按 words 重新分句，中文不插入空格", async () => {
		mockPayload({
			text: "这是第一句话。今天天气很好。",
			language: "zh",
			segments: [
				{
					id: 1,
					start: 0,
					end: 3,
					text: "这是第一句话。今天天气很好。",
				},
			],
			words: [
				{ start: 0, end: 0.5, word: "这是" },
				{ start: 0.5, end: 1, word: "第一句话。" },
				{ start: 1.5, end: 2, word: "今天" },
				{ start: 2, end: 2.5, word: "天气" },
				{ start: 2.5, end: 3, word: "很好。" },
			],
		});

		const result = await runTranscribe();
		expect(result.segments).toEqual([
			{ text: "这是第一句话。", start: 0, end: 1 },
			{ text: "今天天气很好。", start: 1.5, end: 3 },
		]);
		expect(result.language).toBe("zh");
	});

	test("英文单词之间保留空格", async () => {
		mockPayload({
			text: "hello world good morning",
			words: [
				{ start: 0, end: 0.5, word: "hello" },
				{ start: 0.5, end: 1, word: "world" },
				{ start: 1.5, end: 2, word: "good" },
				{ start: 2, end: 2.5, word: "morning" },
			],
		});

		const result = await runTranscribe();
		expect(result.segments).toEqual([
			{ text: "hello world good morning", start: 0, end: 2.5 },
		]);
	});

	test("没有时间戳数组时用整段文本兜底", async () => {
		mockPayload({ text: "fallback text", language: "en" });

		const result = await runTranscribe();
		expect(result.segments).toEqual([
			{ text: "fallback text", start: 0, end: 5 },
		]);
		expect(result.language).toBe("en");
	});

	test("长音频拆成多个子请求，时间戳按偏移合并", async () => {
		let calls = 0;
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: async () => {
				calls += 1;
				return new Response(
					JSON.stringify({
						text: "测试",
						language: "zh",
						words: [{ start: 0, end: 1, word: "测试" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		});

		// 90 秒：35 秒一片、2 秒重叠 → 0/33/66 三片
		const samples = new Float32Array(90 * 16_000);
		const wav = new Uint8Array(encodeWav({ samples, sampleRate: 16_000 }));
		const transcribe = modelinkProtocol.transcribe;
		if (!transcribe) throw new Error("modelink transcribe is missing");

		const result = await transcribe({
			model: "qwen/qwen-audio-3.0-asr-flash",
			apiKey: "test-key",
			baseUrl: "https://example.test/v1",
			audio: wav,
			durationSeconds: 90,
			sampleRate: 16_000,
			language: "zh",
		});

		expect(calls).toBe(3);
		expect(result.segments.map((segment) => segment.start)).toEqual([
			0, 33, 66,
		]);
	});

	test("上游判定「无可识别词语」时交空结果，且不再重试其他格式", async () => {
		let calls = 0;
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: async () => {
				calls += 1;
				return new Response(
					JSON.stringify({
						error: {
							code: "CLIENT_ERROR",
							message: "ASR_RESPONSE_HAVE_NO_WORDS",
							param: "",
							type: "invalid_request_error",
						},
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			},
		});

		const result = await runTranscribe();

		// 确定性回答：只请求一次，不换 response_format 重试
		expect(calls).toBe(1);
		expect(result.segments).toEqual([]);
		expect(result.text).toBe("");
	});

	test("其他 400 错误仍然走完整的格式重试链并抛出最后一次失败", async () => {
		let calls = 0;
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: async () => {
				calls += 1;
				return new Response(
					JSON.stringify({
						error: {
							code: "CLIENT_ERROR",
							message: "AUTH_FAILED",
							param: "",
							type: "invalid_request_error",
						},
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			},
		});

		await expect(runTranscribe()).rejects.toThrow(
			"Modelink 语音转写失败 (400:",
		);
		// verbose_json + granularities → verbose_json → json 三种格式都试过
		expect(calls).toBe(3);
	});
});
