/**
 * 提示词增强前后的轻量 diff：公共前缀/后缀 + 中段替换。
 * 展示用（红删绿加），不做通用文本 diff——改写通常保留主体结构，
 * 前后缀法在这类「骨架不变、细节增删」的文本上效果最好且 O(n)。
 */

export interface PromptDiffPart {
	type: "same" | "del" | "add";
	text: string;
}

/** 切 token：拉丁/数字连续串一个，空白串一个，其余逐字符（CJK 逐字）。 */
export function tokenizePromptText(text: string): string[] {
	return text.match(/[A-Za-z0-9]+|\s+|[\s\S]/g) ?? [];
}

export function buildPromptDiff({
	before,
	after,
}: {
	before: string;
	after: string;
}): PromptDiffPart[] {
	if (before === after) {
		return before ? [{ type: "same", text: before }] : [];
	}

	const left = tokenizePromptText(before);
	const right = tokenizePromptText(after);

	let prefix = 0;
	while (
		prefix < left.length &&
		prefix < right.length &&
		left[prefix] === right[prefix]
	) {
		prefix += 1;
	}
	let suffix = 0;
	while (
		suffix < left.length - prefix &&
		suffix < right.length - prefix &&
		left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
	) {
		suffix += 1;
	}

	const parts: PromptDiffPart[] = [];
	const push = ({
		type,
		tokens,
	}: {
		type: PromptDiffPart["type"];
		tokens: string[];
	}): void => {
		if (tokens.length === 0) return;
		const text = tokens.join("");
		const last = parts[parts.length - 1];
		if (last && last.type === type) {
			last.text += text;
			return;
		}
		parts.push({ type, text });
	};

	push({ type: "same", tokens: left.slice(0, prefix) });
	push({ type: "del", tokens: left.slice(prefix, left.length - suffix) });
	push({ type: "add", tokens: right.slice(prefix, right.length - suffix) });
	push({ type: "same", tokens: left.slice(left.length - suffix) });

	return parts;
}
