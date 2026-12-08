"use client";

import {
	WorkActivity,
	WorkActivityContent,
	WorkActivityTrigger,
} from "@cline/ui/components/agent-chat";
import { memo, type ReactNode } from "react";
import { useProcessRowDisclosure } from "./process-rows-collapse";

/**
 * Collapsed summary row for a finished run's working rows. Expanding re-shows
 * the run's normal chat rows (tool calls, thinking traces, narration) under
 * the shared disclosure rail. Keying this block by the work item's stable id
 * preserves its state across renders, and the disclosure also obeys the
 * header's bulk collapse/expand command.
 */
export const WorkBlock = memo(function WorkBlock({
	durationMilliseconds,
	toolCallCount,
	children,
}: {
	durationMilliseconds?: number;
	toolCallCount: number;
	children: ReactNode;
}) {
	const { open, setOpen } = useProcessRowDisclosure();
	return (
		<WorkActivity onOpenChange={setOpen} open={open}>
			<WorkActivityTrigger
				durationMilliseconds={durationMilliseconds}
				toolCallCount={toolCallCount}
			/>
			<WorkActivityContent>{children}</WorkActivityContent>
		</WorkActivity>
	);
});
