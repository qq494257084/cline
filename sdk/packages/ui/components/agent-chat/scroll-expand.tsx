"use client";

import {
	type CSSProperties,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";

/** Sub-pixel slack so a rounding remainder never reads as clipped content. */
const CLIP_TOLERANCE_PX = 1;

export type ScrollExpandState = {
	/** Rendered at full height instead of the capped, scrollable one. */
	expanded: boolean;
	/** Whether the box is clipped right now, i.e. worth offering the toggle. */
	overflowing: boolean;
	ref: RefObject<HTMLElement | null>;
	toggle: () => void;
};

/**
 * Inline styles beat both a stylesheet rule (`.cline-chat-thinking-content`)
 * and a caller's utility class (`max-h-64`) on the same element, which is what
 * dropping the cap needs.
 */
export function expandedScrollStyle(
	expanded: boolean,
): CSSProperties | undefined {
	return expanded ? { maxHeight: "none", overflow: "visible" } : undefined;
}

/**
 * Height-capped boxes (thinking traces, command output, tool text) hide their
 * tail behind a scrollbar. This tracks whether a box is actually clipped — the
 * toggle is only worth showing then — and drops the cap on demand so the whole
 * box can be captured in one screenshot.
 */
export function useScrollExpand<T extends HTMLElement = HTMLDivElement>(): {
	expanded: boolean;
	overflowing: boolean;
	ref: RefObject<T | null>;
	toggle: () => void;
} {
	const ref = useRef<T>(null);
	const [expanded, setExpanded] = useState(false);
	const [overflowing, setOverflowing] = useState(false);

	const measure = useCallback(() => {
		const element = ref.current;
		if (!element) return;
		const clipped =
			element.scrollHeight - element.clientHeight > CLIP_TOLERANCE_PX;
		setOverflowing((previous) => (previous === clipped ? previous : clipped));
	}, []);

	// A capped box keeps its own height while its content grows, so nothing
	// resizes to observe: watch the content instead. Full height never clips,
	// so there is nothing to measure until the cap comes back.
	useEffect(() => {
		const element = ref.current;
		if (!element || expanded) return;
		measure();
		const contentObserver = new MutationObserver(measure);
		contentObserver.observe(element, {
			characterData: true,
			childList: true,
			subtree: true,
		});
		// jsdom and older embedded webviews ship no ResizeObserver.
		const sizeObserver =
			typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
		sizeObserver?.observe(element);
		return () => {
			contentObserver.disconnect();
			sizeObserver?.disconnect();
		};
	}, [expanded, measure]);

	const toggle = useCallback(() => setExpanded((previous) => !previous), []);

	return { expanded, overflowing, ref, toggle };
}

export function ScrollExpandToggle({
	expanded,
	label,
	onToggle,
}: {
	expanded: boolean;
	/** What the box holds, for the accessible label: "Expand command output". */
	label: string;
	onToggle: () => void;
}) {
	const action = expanded ? "Collapse" : "Expand";
	return (
		<button
			aria-expanded={expanded}
			aria-label={`${action} ${label}`}
			className="cline-chat-scroll-expand-toggle"
			onClick={(event) => {
				// The row around the box is often clickable; the toggle owns only
				// its own click.
				event.preventDefault();
				event.stopPropagation();
				onToggle();
			}}
			title={`${action} ${label}`}
			type="button"
		>
			{expanded ? (
				<MinimizeIcon className="cline-chat-scroll-expand-icon" />
			) : (
				<MaximizeIcon className="cline-chat-scroll-expand-icon" />
			)}
		</button>
	);
}

function MaximizeIcon({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden="true"
			className={className}
			fill="none"
			height="16"
			viewBox="0 0 24 24"
			width="16"
		>
			<g
				stroke="currentColor"
				strokeLinecap="round"
				strokeLinejoin="round"
				strokeWidth="2"
			>
				<polyline points="15 3 21 3 21 9" />
				<polyline points="9 21 3 21 3 15" />
				<line x1="21" x2="14" y1="3" y2="10" />
				<line x1="3" x2="10" y1="21" y2="14" />
			</g>
		</svg>
	);
}

function MinimizeIcon({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden="true"
			className={className}
			fill="none"
			height="16"
			viewBox="0 0 24 24"
			width="16"
		>
			<g
				stroke="currentColor"
				strokeLinecap="round"
				strokeLinejoin="round"
				strokeWidth="2"
			>
				<polyline points="4 14 10 14 10 20" />
				<polyline points="20 10 14 10 14 4" />
				<line x1="14" x2="21" y1="10" y2="3" />
				<line x1="3" x2="10" y1="21" y2="14" />
			</g>
		</svg>
	);
}
