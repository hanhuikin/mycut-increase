import { describe, expect, test } from "bun:test";
import {
	buildPromptAssistMessages,
	isPromptAssistTarget,
} from "@/services/ai/prompt-assist";

describe("isPromptAssistTarget", () => {
	test("五个目标均合法，其他值非法", () => {
		for (const target of ["t2i", "i2i", "t2v", "i2v", "motion"] as const) {
			expect(isPromptAssistTarget(target)).toBe(true);
		}
		expect(isPromptAssistTarget("t2a")).toBe(false);
		expect(isPromptAssistTarget(42)).toBe(false);
	});
});

describe("buildPromptAssistMessages", () => {
	test("草稿模式：system 按目标与语言，user 带原文", () => {
		const messages = buildPromptAssistMessages({
			target: "t2i",
			language: "zh",
			draft: "柯基在海边奔跑",
		});
		expect(messages).toHaveLength(2);
		expect(messages[0].role).toBe("system");
		expect(messages[0].content).toContain("文生图");
		expect(messages[1]).toEqual({
			role: "user",
			content: "把下面这段提示词优化：\n柯基在海边奔跑",
		});
	});

	test("空草稿走主题：user 为想法句", () => {
		const messages = buildPromptAssistMessages({
			target: "t2v",
			language: "zh",
			theme: "海边日落延时",
		});
		expect(messages[1]?.content).toBe("想法：海边日落延时");
		expect(messages[0].content).toContain("文生视频");
	});

	test("英文语言输出英文 system", () => {
		const messages = buildPromptAssistMessages({
			target: "t2i",
			language: "en",
			draft: "a corgi on the beach",
		});
		expect(messages[0].content).toContain("text-to-image");
	});

	test("i2i 携带参考图数量说明", () => {
		const messages = buildPromptAssistMessages({
			target: "i2i",
			language: "zh",
			draft: "换背景",
			references: 3,
		});
		expect(messages[1].content).toContain("参考图共 3 张");
	});

	test("motion 携带主画面描述", () => {
		const messages = buildPromptAssistMessages({
			target: "motion",
			language: "zh",
			theme: "镜头推近",
			context: "一只柯基在海边奔跑",
		});
		expect(messages[1].content).toContain("主画面描述：一只柯基在海边奔跑");
	});

	test("超长草稿被截断", () => {
		const messages = buildPromptAssistMessages({
			target: "t2i",
			language: "zh",
			draft: "a".repeat(5000),
		});
		expect(messages[1].content.length).toBeLessThan(4200);
	});
});
