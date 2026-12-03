import { describe, expect, test } from "bun:test";
import {
	buildPromptDiff,
	tokenizePromptText,
} from "@/components/ai/prompt-diff";

describe("tokenizePromptText", () => {
	test("拉丁连续串成词、CJK 逐字、空白成组", () => {
		expect(tokenizePromptText("8k 分辨率, cinematic")).toEqual([
			"8k",
			" ",
			"分",
			"辨",
			"率",
			",",
			" ",
			"cinematic",
		]);
	});
});

describe("buildPromptDiff", () => {
	test("相同文本返回单段 same", () => {
		expect(buildPromptDiff({ before: "柯基", after: "柯基" })).toEqual([
			{ type: "same", text: "柯基" },
		]);
		expect(buildPromptDiff({ before: "", after: "" })).toEqual([]);
	});

	test("中段替换：公共前后缀保留，中间红删绿加", () => {
		const parts = buildPromptDiff({
			before: "黄昏的江南水乡，乌篷船划过水面，胶片质感",
			after: "黄昏的江南水乡，白墙黛瓦倒映水中，胶片质感，35mm 颗粒",
		});
		expect(parts[0]).toEqual({ type: "same", text: "黄昏的江南水乡，" });
		expect(parts.some((p) => p.type === "del" && p.text.includes("乌篷船"))).toBe(
			true,
		);
		expect(
			parts.some((p) => p.type === "add" && p.text.includes("白墙黛瓦")),
		).toBe(true);
		expect(parts[parts.length - 1].type).toBe("add");
	});

	test("真中段替换（尾部相同）：del + add 后保留尾部 same", () => {
		const parts = buildPromptDiff({
			before: "黄昏的水乡，乌篷船，胶片质感",
			after: "黄昏的水乡，白墙黛瓦，胶片质感",
		});
		expect(parts).toEqual([
			{ type: "same", text: "黄昏的水乡，" },
			{ type: "del", text: "乌篷船" },
			{ type: "add", text: "白墙黛瓦" },
			{ type: "same", text: "，胶片质感" },
		]);
	});

	test("纯追加：前缀保留 + add", () => {
		const parts = buildPromptDiff({ before: "柯基", after: "柯基在海边奔跑" });
		expect(parts[0]).toEqual({ type: "same", text: "柯基" });
		expect(parts[1]).toEqual({ type: "add", text: "在海边奔跑" });
	});

	test("完全替换：del + add", () => {
		const parts = buildPromptDiff({ before: "猫", after: "狗" });
		expect(parts).toEqual([
			{ type: "del", text: "猫" },
			{ type: "add", text: "狗" },
		]);
	});
});
