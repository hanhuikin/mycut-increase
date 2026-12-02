"use client";

import { useEffect } from "react";

/**
 * 全屏图片预览遮罩：点击空白或按 Esc 关闭。
 *
 * 素材库、文生图、多图生图共用。url 为 null 时不渲染。
 */
export function ImageLightbox({
	url,
	onClose,
	label,
}: {
	url: string | null;
	onClose: () => void;
	label?: string;
}) {
	useEffect(() => {
		if (!url) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [url, onClose]);

	if (!url) return null;

	return (
		<div
			className="fixed inset-0 z-100 flex items-center justify-center bg-black/80 p-6"
			onClick={onClose}
			onKeyDown={(event) => {
				if (
					event.key === "Escape" ||
					event.key === "Enter" ||
					event.key === " "
				) {
					onClose();
				}
			}}
			role="button"
			tabIndex={0}
			aria-label={label}
		>
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img
				src={url}
				alt=""
				className="max-h-full max-w-full rounded-lg object-contain"
			/>
		</div>
	);
}
