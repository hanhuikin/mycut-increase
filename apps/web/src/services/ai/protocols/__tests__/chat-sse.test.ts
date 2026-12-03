import { describe, expect, test } from "bun:test";
import { parseChatSseLine } from "../modelink";

describe("parseChatSseLine", () => {
	test("解析 delta 内容", () => {
		expect(
			parseChatSseLine(
				'data: {"choices":[{"delta":{"content":"你好"}}]}',
			),
		).toBe("你好");
	});

	test("[DONE] / 空行 / 非 data 行返回 null", () => {
		expect(parseChatSseLine("data: [DONE]")).toBeNull();
		expect(parseChatSseLine("data:")).toBeNull();
		expect(parseChatSseLine(": keep-alive")).toBeNull();
		expect(parseChatSseLine("event: ping")).toBeNull();
	});

	test("role-only 块与坏 JSON 返回 null", () => {
		expect(
			parseChatSseLine('data: {"choices":[{"delta":{"role":"assistant"}}]}'),
		).toBeNull();
		expect(parseChatSseLine("data: {broken")).toBeNull();
	});
});
