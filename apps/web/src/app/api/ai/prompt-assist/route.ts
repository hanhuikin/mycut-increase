import { withRoute } from "@/services/logging/with-route";
import { type NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { getSessionUser } from "@/auth/guard";
import { db } from "@/db";
import { aiModels } from "@/db/schema";
import { getModel, estimateModelCost } from "@/services/admin/models";
import {
	resolveChannelChain,
	type RoutedChannel,
} from "@/services/admin/channels";
import {
	countFreezesToday,
	freezeForTask,
	getBalance,
	refundTask,
	settleTask,
	LedgerError,
} from "@/services/billing/ledger";
import {
	buildPromptAssistMessages,
	isPromptAssistTarget,
} from "@/services/ai/prompt-assist";
import { logger } from "@/services/logging/logger";

/**
 * 提示词辅助生成（方案 A）：服务端挑选一个已配置渠道的 `llm` 模型，流式
 * 调用网关对话接口，把文本增量以 SSE 转发给浏览器。
 *
 * 计费沿用转写路由的机制：admin 给模型配了 `pricePerCall` 就按次冻结/结算，
 * 失败退回；0 或 null 即免费试点。辅助模型由服务端选择，客户端不指定。
 */

const MAX_ATTEMPT_MODELS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

interface AssistBody {
	target: string;
	language?: string;
	draft?: string;
	theme?: string;
	references?: number;
	context?: string;
	refId?: string;
}

function parseAssistBody(raw: unknown): AssistBody | null {
	if (!isRecord(raw)) return null;
	const text = (key: string): string | undefined => {
		const value = raw[key];
		return typeof value === "string" ? value : undefined;
	};
	return {
		target: text("target") ?? "",
		language: text("language") ?? "zh",
		draft: text("draft"),
		theme: text("theme"),
		references:
			typeof raw.references === "number" && raw.references > 0
				? Math.min(10, Math.floor(raw.references))
				: undefined,
		context: text("context"),
		refId: text("refId") ?? "",
	};
}

/** 第一个配置了可用渠道的 `llm` 模型（渠道需实现流式对话）。 */
async function resolveAssistModel(): Promise<{
	modelId: string;
	upstream: RoutedChannel;
} | null> {
	const rows = await db
		.select({ id: aiModels.id })
		.from(aiModels)
		.where(and(eq(aiModels.kind, "llm"), eq(aiModels.enabled, true)))
		.orderBy(asc(aiModels.sortOrder))
		.limit(MAX_ATTEMPT_MODELS);

	for (const row of rows) {
		const chain = await resolveChannelChain({
			modelId: row.id,
			kind: "llm",
		});
		const routed = chain.find((entry) => entry.protocol.chatStream);
		if (routed?.protocol.chatStream) {
			return { modelId: row.id, upstream: routed };
		}
	}
	return null;
}

function sseEvent({
	controller,
	payload,
}: {
	controller: ReadableStreamDefaultController<Uint8Array>;
	payload: Record<string, unknown>;
}): void {
	controller.enqueue(
		new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`),
	);
}

async function postHandler(request: NextRequest) {
	const user = await getSessionUser();
	if (!user) {
		return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	}

	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid_json" }, { status: 400 });
	}
	const body = parseAssistBody(raw);
	if (!body || !isPromptAssistTarget(body.target)) {
		return NextResponse.json({ error: "invalid_target" }, { status: 400 });
	}
	const draft = (body.draft ?? "").trim();
	const theme = (body.theme ?? "").trim();
	if (!draft && !theme) {
		return NextResponse.json({ error: "prompt_required" }, { status: 400 });
	}

	const resolved = await resolveAssistModel();
	if (!resolved) {
		return NextResponse.json(
			{ error: "no_llm_configured" },
			{ status: 503 },
		);
	}
	const model = await getModel({ id: resolved.modelId });
	if (!model) {
		return NextResponse.json(
			{ error: "no_llm_configured" },
			{ status: 503 },
		);
	}

	const refId = body.refId;
	const cost = estimateModelCost({
		model,
		resolution: "720p",
		seconds: 1,
	});

	if (model.dailyLimit != null && cost > 0) {
		const usedToday = await countFreezesToday({
			userId: user.id,
			modelId: model.id,
		});
		if (usedToday >= model.dailyLimit) {
			return NextResponse.json({ error: "daily_limit" }, { status: 429 });
		}
	}

	if (cost > 0) {
		if (!refId) {
			return NextResponse.json({ error: "ref_required" }, { status: 400 });
		}
		try {
			await freezeForTask({
				userId: user.id,
				refId,
				amount: cost,
				note: `${model.label} prompt-assist`,
				modelId: model.id,
				seconds: 1,
			});
		} catch (error) {
			if (error instanceof LedgerError && error.code === "insufficient") {
				return NextResponse.json(
					{
						error: "insufficient",
						cost,
						balance: await getBalance({ userId: user.id }),
					},
					{ status: 402 },
				);
			}
			throw error;
		}
	}

	const messages = buildPromptAssistMessages({
		target: body.target,
		language: body.language ?? "zh",
		...(draft ? { draft } : {}),
		...(theme && !draft ? { theme } : {}),
		...(body.references != null ? { references: body.references } : {}),
		...(body.context ? { context: body.context } : {}),
	});

	const upstream = resolved.upstream;
	const chatStream = upstream.protocol.chatStream;
	if (!chatStream) {
		// resolveAssistModel guarantees this; narrow for the compiler.
		return NextResponse.json(
			{ error: "no_llm_configured" },
			{ status: 503 },
		);
	}

	const stream = new ReadableStream<Uint8Array>({
		start: async (controller) => {
			let text = "";
			try {
				const result = await chatStream.call(upstream.protocol, {
					model: upstream.upstreamModel,
					apiKey: upstream.apiKey,
					baseUrl: upstream.baseUrl,
					messages,
					signal: request.signal,
					onDelta: (delta) => {
						text += delta;
						sseEvent({ controller, payload: { t: "delta", v: delta } });
					},
				});
				const finalText = (result.text || text).trim();
				if (!finalText) {
					throw new Error("模型返回了空结果");
				}
				if (cost > 0) {
					try {
						await settleTask({
							userId: user.id,
							refId: refId ?? "",
							actual: cost,
							modelId: model.id,
						});
					} catch (error) {
						logger.warn("prompt-assist settle failed", { error });
					}
				}
				sseEvent({ controller, payload: { t: "done", v: finalText } });
			} catch (error) {
				if (cost > 0 && refId) {
					try {
						await refundTask({
							userId: user.id,
							refId,
							note: "prompt-assist failed",
							modelId: model.id,
						});
					} catch (refundError) {
						logger.warn("prompt-assist refund failed", {
							error: refundError,
						});
					}
				}
				const message =
					error instanceof Error ? error.message : "辅助生成失败";
				logger.warn("prompt-assist upstream failed", {
					error: message,
					model_id: resolved.modelId,
				});
				sseEvent({ controller, payload: { t: "error", v: message } });
			} finally {
				controller.close();
			}
		},
	});

	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		},
	});
}

export const POST = withRoute(postHandler);
