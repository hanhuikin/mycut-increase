import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { CLOUD_CHUNK_SECONDS, encodeWav, transcribeWithCloud } from "../cloud";

/**
 * Cloud ASR client: WAV packaging and chunk stitching. The network is stubbed;
 * what is under test is the 4-minute slicing, the two-second overlap dedupe and
 * the absolute timestamps handed to the caption builder.
 */

const SAMPLE_RATE = 16_000;

describe("WAV 编码", () => {
	test("写出 16kHz 单声道 PCM16 头与样本", () => {
		const samples = new Float32Array([0, 1, -1, 0.5]);
		const view = new DataView(encodeWav({ samples, sampleRate: SAMPLE_RATE }));
		const ascii = ({
			offset,
			length,
		}: {
			offset: number;
			length: number;
		}): string =>
			Array.from(new Uint8Array(view.buffer, offset, length))
				.map((byte) => String.fromCharCode(byte))
				.join("");

		expect(ascii({ offset: 0, length: 4 })).toBe("RIFF");
		expect(ascii({ offset: 8, length: 4 })).toBe("WAVE");
		expect(ascii({ offset: 12, length: 4 })).toBe("fmt ");
		expect(ascii({ offset: 36, length: 4 })).toBe("data");
		expect(view.getUint16(20, true)).toBe(1); // PCM
		expect(view.getUint16(22, true)).toBe(1); // mono
		expect(view.getUint32(24, true)).toBe(SAMPLE_RATE);
		expect(view.getUint16(34, true)).toBe(16);
		expect(view.getUint32(40, true)).toBe(samples.length * 2);
		expect(view.getInt16(44, true)).toBe(0);
		expect(view.getInt16(46, true)).toBe(32767);
		expect(view.getInt16(48, true)).toBe(-32768);
		expect(view.getInt16(50, true)).toBe(16383);
	});
});

describe("云端分片转写", () => {
	const originalFetch = globalThis.fetch;
	const bodies: FormData[] = [];
	let callCount = 0;

	beforeEach(() => {
		bodies.length = 0;
		callCount = 0;
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: async (_url: string, init?: RequestInit) => {
				callCount += 1;
				if (init?.body instanceof FormData) bodies.push(init.body);
				// 第一片：正常行 + 落在重叠区尾部、应被丢弃的一行
				// 第二片：从 238s 开始，行首相对该片为 0
				const segments =
					callCount === 1
						? [
								{ text: "第一行", start: 0, end: 2 },
								{ text: "重叠尾巴", start: 241, end: 242 },
							]
						: [{ text: "第二行", start: 0, end: 2 }];
				return new Response(
					JSON.stringify({ text: "", segments, language: "zh" }),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			},
		});
	});

	afterAll(() => {
		globalThis.fetch = originalFetch;
	});

	test("切片上传、去重重叠并换算绝对时间", async () => {
		const seconds = CLOUD_CHUNK_SECONDS + 60; // 两片
		const audioData = new Float32Array(seconds * SAMPLE_RATE);
		const progresses: number[] = [];

		const result = await transcribeWithCloud({
			audioData,
			sampleRate: SAMPLE_RATE,
			language: "zh",
			modelId: "qwen-audio-3.0-asr-flash",
			onProgress: (progress) => progresses.push(progress.progress),
		});

		expect(callCount).toBe(2);
		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.get("modelId")).toBe("qwen-audio-3.0-asr-flash");
		expect(bodies[0]?.get("language")).toBe("zh");
		expect(bodies[0]?.get("sampleRate")).toBe(String(SAMPLE_RATE));
		expect(bodies[0]?.get("file")).toBeInstanceOf(Blob);

		// 第一行在 0–2s；重叠尾巴的中点 241.75s 已越过 238s 的分片辖区，丢弃；
		// 第二行相对第二片 0–2s，换成整段音频为 238–240s。
		expect(result.segments).toEqual([
			{ text: "第一行", start: 0, end: 2 },
			{ text: "第二行", start: 238, end: 240 },
		]);
		expect(result.text).toBe("第一行 第二行");
		expect(result.language).toBe("zh");
		expect(progresses.at(-1)).toBe(100);
	});
});
