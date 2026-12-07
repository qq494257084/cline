import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * Keeps drafts outside the keyed chat pane so navigation can safely unmount it.
 * Keystrokes only update the ref/cache; external edits also update the composer.
 * The caller remounts this hook when the thread changes.
 */
export function usePromptDraft(drafts: Map<string, string>, threadId: string) {
	const promptInputRef = useRef(drafts.get(threadId) ?? "");
	const mountedRef = useRef(true);
	const revisionRef = useRef(0);
	useLayoutEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			revisionRef.current += 1;
		};
	}, []);
	const [promptDraft, setPromptDraft] = useState(() => ({
		version: 0,
		value: promptInputRef.current,
	}));
	const handlePromptInputChange = useCallback(
		(value: string) => {
			if (!mountedRef.current) return;
			// The composer echoes external replacements. Those acknowledgements
			// aren't new edits and must not invalidate a pending send's recovery.
			if (promptInputRef.current !== value) revisionRef.current += 1;
			promptInputRef.current = value;
			if (value) {
				drafts.set(threadId, value);
			} else {
				drafts.delete(threadId);
			}
		},
		[drafts, threadId],
	);
	const setPromptInput = useCallback(
		(value: string) => {
			if (!mountedRef.current) return;
			// Even an equal-valued external replacement supersedes pending work.
			revisionRef.current += 1;
			handlePromptInputChange(value);
			setPromptDraft((prev) => ({ version: prev.version + 1, value }));
		},
		[handlePromptInputChange],
	);
	const clearPromptForSend = useCallback((sentText?: string) => {
		// The composer clears its own text (echoing an empty value through
		// handlePromptInputChange) before this runs, so promptInputRef is
		// already "" here. Park the caller-supplied sent text instead; fall
		// back to the ref only when no text is passed.
		const sent = sentText ?? promptInputRef.current;
		setPromptInput("");
		// Park the submitted text in the draft cache while the send is in
		// flight. A failed send that can no longer reach this (possibly
		// unmounted) pane still leaves the text here, so reopening the thread
		// restores it; confirmPromptSent removes it once the runtime took it.
		if (sent) {
			drafts.set(threadId, sent);
		}
		const revision = revisionRef.current;
		return (value: string): boolean => {
			if (
				!mountedRef.current ||
				revisionRef.current !== revision ||
				promptInputRef.current.trim() !== ""
			) {
				return false;
			}
			setPromptInput(value);
			return true;
		};
	}, [drafts, setPromptInput, threadId]);
	const confirmPromptSent = useCallback(
		(sent: string) => {
			if (sent && drafts.get(threadId) === sent) {
				drafts.delete(threadId);
			}
		},
		[drafts, threadId],
	);

	return {
		promptInputRef,
		promptDraft,
		setPromptInput,
		handlePromptInputChange,
		clearPromptForSend,
		confirmPromptSent,
	};
}
