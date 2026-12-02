import { withRoute } from "@/services/logging/with-route";
import { type NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/auth/guard";
import {
	deleteTask,
	getTask,
	setTaskImageThumbnails,
} from "@/services/ai/tasks";

/** One task's live state (synced on read). */
// eslint-disable-next-line opencut/prefer-object-params -- Next.js route handler signature
async function getHandler(
	_request: NextRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const user = await getSessionUser();
	if (!user) {
		return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	}
	const { id } = await params;
	const task = await getTask({ userId: user.id, id });
	if (!task) {
		return NextResponse.json({ error: "not_found" }, { status: 404 });
	}
	return NextResponse.json({ task });
}

/** Remove a finished record. Active tasks are rejected by the service. */
// eslint-disable-next-line opencut/prefer-object-params -- Next.js route handler signature
async function deleteHandler(
	_request: NextRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const user = await getSessionUser();
	if (!user) {
		return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	}
	const { id } = await params;
	const deleted = await deleteTask({ userId: user.id, id });
	if (!deleted) {
		return NextResponse.json({ error: "not_found_or_active" }, { status: 404 });
	}
	return NextResponse.json({ ok: true });
}

/**
 * Attach the browser-made preview renditions to a finished image task.
 * The pixels come from the client (the server never stores originals), but
 * ownership/status/mode are enforced in the service.
 */
// eslint-disable-next-line opencut/prefer-object-params -- Next.js route handler signature
async function patchHandler(
	request: NextRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const user = await getSessionUser();
	if (!user) {
		return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	}
	// 4 × 1024px WebP is far below this; reject oversized payloads early.
	const contentLength = Number(request.headers.get("content-length") ?? 0);
	if (contentLength > 6 * 1024 * 1024) {
		return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
	}
	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid_json" }, { status: 400 });
	}
	const thumbnails =
		typeof raw === "object" &&
		raw !== null &&
		"imageThumbnails" in raw &&
		Array.isArray(raw.imageThumbnails)
			? raw.imageThumbnails.filter(
					(value): value is string => typeof value === "string",
				)
			: [];
	if (thumbnails.length === 0) {
		return NextResponse.json(
			{ error: "thumbnails_required" },
			{ status: 400 },
		);
	}
	const { id } = await params;
	const saved = await setTaskImageThumbnails({
		userId: user.id,
		id,
		thumbnails,
	});
	if (!saved) {
		return NextResponse.json(
			{ error: "not_found_or_not_image" },
			{ status: 404 },
		);
	}
	return NextResponse.json({ ok: true });
}

export const PATCH = withRoute(patchHandler);

export const DELETE = withRoute(deleteHandler);

export const GET = withRoute(getHandler);
