import { withRoute } from "@/services/logging/with-route";
import { type NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/auth/guard";
import {
	estimateModelCost,
	getModel,
	hasModelGrant,
} from "@/services/admin/models";
import { familyForKind, resolveChannelChain } from "@/services/admin/channels";
import {
	countFreezesToday,
	freezeForTask,
	getBalance,
	hasFrozenRef,
	LedgerError,
	refundTask,
	settleTask,
} from "@/services/billing/ledger";

/** Upstream (Modelink) audio limit: 25 MiB per transcription request. */
const MAX_AUDIO_BYTES = 26_214_400;
/** Canonical PCM WAV header: the samples start right after it. */
const WAV_HEADER_BYTES = 44;

function parseLanguage(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return !trimmed || trimmed === "auto" ? undefined : trimmed.slice(0, 32);
}

function parseSampleRate(value: unknown): number {
	const parsed = typeof value === "string" ? Number(value) : Number.NaN;
	return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 48000
		? Math.round(parsed)
		: 16_000;
}

/** 16-bit mono PCM: two bytes per sample after the header. */
function wavDurationSeconds({
	bytes,
	sampleRate,
}: {
	bytes: Uint8Array;
	sampleRate: number;
}): number {
	const dataBytes = Math.max(0, bytes.byteLength - WAV_HEADER_BYTES);
	return dataBytes / (sampleRate * 2);
}

/**
 * Cloud speech-to-text. The browser uploads one ≤4-minute 16 kHz mono WAV per
 * call (chunking in the client keeps requests under the ingress limit and the
 * upstream's 5-minute ceiling), and this route resolves a channel, freezes
 * points and performs the synchronous transcription.
 *
 * Billing is per call (`pricePerCall`): each chunk is one call, because each
 * one is one upstream request.
 */
async function postHandler(request: NextRequest) {
	const user = await getSessionUser();
	if (!user) {
		return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return NextResponse.json({ error: "invalid_form" }, { status: 400 });
	}

	const file = form.get("file");
	if (!(file instanceof File)) {
		return NextResponse.json({ error: "audio_required" }, { status: 400 });
	}

	const modelId =
		typeof form.get("modelId") === "string" ? String(form.get("modelId")) : "";
	const model = modelId ? await getModel({ id: modelId }) : null;
	if (!model || !model.enabled) {
		return NextResponse.json({ error: "model_unavailable" }, { status: 404 });
	}
	if (model.kind !== "asr") {
		return NextResponse.json({ error: "model_not_asr" }, { status: 400 });
	}

	const refId =
		typeof form.get("refId") === "string" ? String(form.get("refId")) : "";
	if (!refId) {
		return NextResponse.json({ error: "refId_required" }, { status: 400 });
	}
	if (await hasFrozenRef({ refId })) {
		return NextResponse.json({ error: "refId_reused" }, { status: 409 });
	}

	if (
		model.requiresPro &&
		user.plan !== "pro" &&
		!(await hasModelGrant({ userId: user.id, modelId: model.id }))
	) {
		return NextResponse.json({ error: "pro_required" }, { status: 403 });
	}

	if (familyForKind(model.kind) !== "asr") {
		return NextResponse.json({ error: "model_not_asr" }, { status: 400 });
	}

	const bytes = new Uint8Array(await file.arrayBuffer());
	if (bytes.byteLength <= WAV_HEADER_BYTES) {
		return NextResponse.json({ error: "audio_empty" }, { status: 400 });
	}
	if (bytes.byteLength > MAX_AUDIO_BYTES) {
		return NextResponse.json({ error: "audio_too_large" }, { status: 413 });
	}

	const sampleRate = parseSampleRate(form.get("sampleRate"));
	const language = parseLanguage(form.get("language"));
	const durationSeconds = wavDurationSeconds({ bytes, sampleRate });
	const cost = estimateModelCost({
		model,
		resolution: "720p",
		seconds: Math.max(1, Math.round(durationSeconds)),
	});

	if (model.dailyLimit != null) {
		const usedToday = await countFreezesToday({
			userId: user.id,
			modelId: model.id,
		});
		if (usedToday >= model.dailyLimit) {
			return NextResponse.json({ error: "daily_limit" }, { status: 429 });
		}
	}

	const chain = await resolveChannelChain({
		modelId: model.id,
		kind: model.kind,
	});
	const attempts = chain.filter((routed) => routed.protocol.transcribe);
	if (attempts.length === 0) {
		return NextResponse.json(
			{ error: "no_channel_available" },
			{ status: 503 },
		);
	}

	if (cost > 0) {
		try {
			await freezeForTask({
				userId: user.id,
				refId,
				amount: cost,
				note: `${model.label} ${durationSeconds.toFixed(0)}s`,
				modelId: model.id,
				seconds: Math.max(1, Math.round(durationSeconds)),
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

	const failures: string[] = [];
	for (const routed of attempts) {
		try {
			const result = await routed.protocol.transcribe?.({
				model: routed.upstreamModel,
				apiKey: routed.apiKey,
				baseUrl: routed.baseUrl,
				audio: bytes,
				durationSeconds,
				sampleRate,
				...(language ? { language } : {}),
			});
			if (!result) {
				throw new Error("供应商未返回转写结果");
			}
			if (!result.text && result.segments.length === 0) {
				// 音频里没有可识别语音（纯音乐 / 背景音）：这是确定性结果而非渠道
				// 故障，换渠道只会得到同样的回答。上游按音频时长计费已经发生，但
				// 用户没拿到任何内容，退回冻结点数并以空结果收尾——客户端按
				// 「未生成任何字幕」提示，不再走 all_channels_failed。
				if (cost > 0) {
					await refundTask({
						userId: user.id,
						refId,
						note: "no speech recognised",
						modelId: model.id,
					});
				}
				return NextResponse.json({
					text: "",
					segments: [],
					language: result.language ?? language ?? null,
					channelId: routed.channel.id,
				});
			}
			if (cost > 0) {
				// Settle failing must not discard a transcript the upstream already
				// produced (and charged for): the freeze can be reconciled later.
				try {
					await settleTask({
						userId: user.id,
						refId,
						actual: cost,
						modelId: model.id,
					});
				} catch (error) {
					console.error("transcribe settle failed:", error);
				}
			}
			return NextResponse.json({
				text: result.text,
				segments: result.segments,
				language: result.language ?? language ?? null,
				channelId: routed.channel.id,
			});
		} catch (error) {
			failures.push(
				`${routed.channel.name}: ${error instanceof Error ? error.message : "未知错误"}`,
			);
		}
	}

	if (cost > 0) {
		await refundTask({
			userId: user.id,
			refId,
			note: "all channels failed",
			modelId: model.id,
		});
	}

	return NextResponse.json(
		{ error: "all_channels_failed", details: failures },
		{ status: 502 },
	);
}

export const POST = withRoute(postHandler);
