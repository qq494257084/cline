"use client";

import { ThinkingBlock } from "@cline/ui/components/agent-chat";
import { MemoizedMarkdown } from "../../../ui/markdown";
import { useProcessRowDisclosure } from "./process-rows-collapse";

/** The shared ThinkingBlock with the app's Markdown pipeline as its body. */
export function ReasoningBlock({
	content,
	durationMilliseconds,
	isActiveProcessRow = false,
	redacted,
	streaming = false,
}: {
	content: string;
	durationMilliseconds?: number;
	/** Whether this is the newest process row of a live run. */
	isActiveProcessRow?: boolean;
	redacted: boolean;
	streaming?: boolean;
}) {
	const { open, setOpen } = useProcessRowDisclosure({ isActiveProcessRow });
	const displayContent = content || (redacted ? "[redacted]" : "");
	if (!displayContent) {
		return null;
	}

	return (
		<ThinkingBlock
			className="my-0"
			durationMilliseconds={durationMilliseconds}
			isStreaming={streaming}
			onOpenChange={setOpen}
			open={open}
			redacted={redacted}
		>
			<MemoizedMarkdown
				classNames="text-sm"
				content={displayContent}
				streaming={streaming}
			/>
		</ThinkingBlock>
	);
}
