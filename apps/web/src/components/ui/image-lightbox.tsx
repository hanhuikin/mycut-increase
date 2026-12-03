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
		// z-300 + pointer-events-auto：必须高于 Dialog 的 z-250（蒙层 + 内容），
		// 否则从生图对话框里点预览时大图会被压到对话框下面；且模态对话框打开
		// 期间 Radix 会给 body 设 pointer-events:none，lightbox 在对话框子树
		// 之外，不显式恢复就点不到（点击空白关闭失效）。
		<div
			className="pointer-events-auto fixed inset-0 z-300 flex items-center justify-center bg-black/80 p-6"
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
