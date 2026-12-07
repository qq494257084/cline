// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	Conversation,
	ConversationContent,
	ConversationScrollButton,
	ConversationViewport,
	formatThoughtLabel,
	formatWorkActivityLabel,
	Message,
	MessageContent,
	Reasoning,
	ReasoningContent,
	ReasoningTrigger,
	ThinkingBlock,
	ToolActivity,
	ToolActivityCode,
	ToolActivityContent,
	ToolActivityTrigger,
	WorkActivity,
	WorkActivityContent,
	WorkActivityTrigger,
} from "../components/agent-chat";
import { getInertAttributeValue } from "../components/agent-chat/disclosure";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	HTMLElement.prototype.scrollTo = vi.fn();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});

async function render(element: React.ReactNode) {
	await act(async () => root.render(element));
}

describe("@cline/ui agent chat primitives", () => {
	it("uses the inert prop form supported by each React major", () => {
		expect(getInertAttributeValue(false, "18.3.1")).toBe("");
		expect(getInertAttributeValue(false, "19.2.4")).toBe(true);
		expect(getInertAttributeValue(true, "18.3.1")).toBeUndefined();
		expect(getInertAttributeValue(true, "19.2.4")).toBeUndefined();
	});

	it("marks message roles without requiring a runtime message schema", async () => {
		await render(
			<Message from="assistant">
				<MessageContent>Hello from Cline</MessageContent>
			</Message>,
		);

		const message = container.querySelector(".cline-chat-message");
		expect(message?.getAttribute("data-role")).toBe("assistant");
		expect(message?.textContent).toContain("Hello from Cline");
	});

	it("gives the scrollable conversation log accessible defaults", async () => {
		await render(
			<Conversation>
				<ConversationViewport>
					<ConversationContent />
				</ConversationViewport>
			</Conversation>,
		);

		const viewport = container.querySelector(
			".cline-chat-conversation-viewport",
		);
		expect(viewport?.getAttribute("aria-label")).toBe("Agent conversation");
		expect(viewport?.getAttribute("role")).toBe("log");
		expect(viewport?.getAttribute("tabindex")).toBe("0");
	});

	it("exposes an accessible reasoning disclosure", async () => {
		await render(
			<Reasoning>
				<ReasoningTrigger />
				<ReasoningContent>Inspect the shared contract</ReasoningContent>
			</Reasoning>,
		);

		const trigger = container.querySelector("button");
		const panelId = trigger?.getAttribute("aria-controls");
		const panel = document.getElementById(panelId ?? "");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(panel?.getAttribute("data-state")).toBe("closed");
		expect(panel?.getAttribute("aria-hidden")).toBe("true");
		expect(panel?.getAttribute("inert")).toBe("");
		expect(panel?.textContent).not.toContain("Inspect the shared contract");

		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		expect(panel?.getAttribute("data-state")).toBe("open");
		expect(panel?.getAttribute("aria-hidden")).toBe("false");
		expect(panel?.hasAttribute("inert")).toBe(false);
		expect(panel?.textContent).toContain("Inspect the shared contract");

		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(panel?.getAttribute("data-state")).toBe("closed");
		expect(panel?.getAttribute("inert")).toBe("");
		expect(panel?.textContent).toContain("Inspect the shared contract");
	});

	it("keeps a streaming reasoning body pinned to its newest text", async () => {
		const renderTrace = (text: string, isStreaming: boolean) => (
			<Reasoning defaultOpen isStreaming={isStreaming}>
				<ReasoningTrigger />
				<ReasoningContent>
					<span>{text}</span>
				</ReasoningContent>
			</Reasoning>
		);

		await render(renderTrace("first thought", true));
		const body = container.querySelector<HTMLDivElement>(
			".cline-chat-reasoning-content",
		);
		expect(body).not.toBeNull();
		if (!body) return;

		// jsdom has no layout: stand in for a height-capped, overflowing body so
		// the bottom pin has something to move.
		let scrollTop = 0;
		Object.defineProperties(body, {
			clientHeight: { configurable: true, value: 120 },
			scrollHeight: { configurable: true, value: 480 },
			scrollTop: {
				configurable: true,
				get: () => scrollTop,
				set: (value: number) => {
					scrollTop = value;
				},
			},
		});

		await render(renderTrace("first and second thought", true));
		expect(body.scrollTop).toBe(480);

		// A finished trace keeps whatever position the reader left it at.
		body.scrollTop = 0;
		await render(renderTrace("first, second and third thought", false));
		expect(body.scrollTop).toBe(0);
	});

	it("offers a full-height toggle only while a code block is clipped", async () => {
		const renderCode = (text: string) => (
			<ToolActivityCode expandable>{text}</ToolActivityCode>
		);

		await render(renderCode("short"));
		const code = container.querySelector<HTMLPreElement>(
			".cline-chat-tool-code",
		);
		expect(code).not.toBeNull();
		if (!code) return;
		expect(
			container.querySelector(".cline-chat-scroll-expand-toggle"),
		).toBeNull();

		// jsdom has no layout: stand in for a capped, overflowing block.
		Object.defineProperties(code, {
			clientHeight: { configurable: true, value: 120 },
			scrollHeight: { configurable: true, value: 480 },
		});

		await render(renderCode("long\nbeyond\nthe cap"));
		await act(async () => {});
		const toggle = container.querySelector<HTMLButtonElement>(
			".cline-chat-scroll-expand-toggle",
		);
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		expect(code.style.maxHeight).toBe("");

		await act(async () => toggle?.click());
		expect(code.style.maxHeight).toBe("none");
		expect(code.style.overflow).toBe("visible");
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");

		await act(async () => toggle?.click());
		expect(code.style.maxHeight).toBe("");
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
	});

	it("renders non-expandable tool activity as static content", async () => {
		await render(
			<ToolActivity expandable={false}>
				<ToolActivityTrigger label="Explored workspace" />
			</ToolActivity>,
		);

		const summary = container.querySelector(".cline-chat-tool-trigger");
		expect(summary?.tagName).toBe("DIV");
		expect(summary?.closest("button")).toBeNull();
	});

	it("swaps the icon for the spinner while the tool is in flight", async () => {
		await render(
			<ToolActivity expandable={false}>
				<ToolActivityTrigger
					icon={<svg data-testid="tool-icon" />}
					label="Editing file app.tsx"
					status="running"
				/>
			</ToolActivity>,
		);

		expect(container.querySelector(".cline-chat-tool-progress")).not.toBeNull();
		expect(container.querySelector("[data-testid='tool-icon']")).toBeNull();

		await render(
			<ToolActivity expandable={false}>
				<ToolActivityTrigger
					icon={<svg data-testid="tool-icon" />}
					label="Edited file app.tsx"
					status="success"
				/>
			</ToolActivity>,
		);

		expect(container.querySelector(".cline-chat-tool-progress")).toBeNull();
		expect(container.querySelector("[data-testid='tool-icon']")).not.toBeNull();
	});

	it("toggles expandable tool details", async () => {
		await render(
			<ToolActivity>
				<ToolActivityTrigger label="Edited 2 files" />
				<ToolActivityContent>theme.css</ToolActivityContent>
			</ToolActivity>,
		);

		const trigger = container.querySelector("button");
		const panelId = trigger?.getAttribute("aria-controls");
		const panel = document.getElementById(panelId ?? "");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(panel?.getAttribute("data-state")).toBe("closed");
		expect(panel?.getAttribute("inert")).toBe("");
		expect(
			container.querySelector(".cline-chat-disclosure-icon"),
		).not.toBeNull();

		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		expect(panel?.getAttribute("data-state")).toBe("open");
		expect(panel?.hasAttribute("inert")).toBe(false);
		expect(panel?.textContent).toContain("theme.css");
	});

	it("hides the disclosure chevron on request while keeping the row clickable", async () => {
		await render(
			<ToolActivity>
				<ToolActivityTrigger
					label="Edited 2 files"
					showDisclosureIcon={false}
				/>
				<ToolActivityContent>theme.css</ToolActivityContent>
			</ToolActivity>,
		);

		const trigger = container.querySelector("button");
		expect(container.querySelector(".cline-chat-disclosure-icon")).toBeNull();

		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		expect(
			document.getElementById(trigger?.getAttribute("aria-controls") ?? "")
				?.textContent,
		).toContain("theme.css");
	});

	it("labels the thinking row by streaming state and duration", async () => {
		expect(formatThoughtLabel(undefined)).toBe("Thinking");
		expect(formatThoughtLabel(0)).toBe("Thought for 0s");
		expect(formatThoughtLabel(120)).toBe("Thought for 1s");
		expect(formatThoughtLabel(2_600)).toBe("Thought for 3s");

		await render(
			<ThinkingBlock isStreaming>
				<p>Considering the options.</p>
			</ThinkingBlock>,
		);
		let trigger = container.querySelector("button") as HTMLButtonElement;
		expect(trigger.textContent).toContain("Thinking");
		expect(trigger.querySelector(".cline-chat-streaming-title")).not.toBeNull();

		await render(
			<ThinkingBlock durationMilliseconds={4_000}>
				<p>Considering the options.</p>
			</ThinkingBlock>,
		);
		trigger = container.querySelector("button") as HTMLButtonElement;
		expect(trigger.textContent).toContain("Thought for 4s");
		expect(trigger.querySelector(".cline-chat-streaming-title")).toBeNull();

		await act(async () => trigger.click());
		const panel = document.getElementById(
			trigger.getAttribute("aria-controls") ?? "",
		);
		expect(panel?.textContent).toContain("Considering the options.");
		expect(
			panel?.querySelector(
				".cline-chat-thinking-content.cline-chat-panel-rail",
			),
		).not.toBeNull();
	});

	it("falls back to a redaction notice without reasoning content", async () => {
		await render(<ThinkingBlock durationMilliseconds={1_000} redacted />);
		const trigger = container.querySelector("button") as HTMLButtonElement;
		await act(async () => trigger.click());
		expect(
			document.getElementById(trigger.getAttribute("aria-controls") ?? "")
				?.textContent,
		).toContain("[redacted]");
	});

	it("formats work summary labels", () => {
		expect(
			formatWorkActivityLabel({
				durationMilliseconds: 252_000,
				toolCallCount: 14,
			}),
		).toBe("Worked for 4m 12s and made 14 tool calls");
		expect(
			formatWorkActivityLabel({ durationMilliseconds: 800, toolCallCount: 1 }),
		).toBe("Worked for 1s and made 1 tool call");
		expect(formatWorkActivityLabel({ durationMilliseconds: 3_720_000 })).toBe(
			"Worked for 1h 2m",
		);
		expect(formatWorkActivityLabel({ toolCallCount: 3 })).toBe(
			"Made 3 tool calls",
		);
		expect(formatWorkActivityLabel({})).toBe("Worked");
	});

	it("toggles the collapsed work summary open and closed", async () => {
		await render(
			<WorkActivity>
				<WorkActivityTrigger durationMilliseconds={65_000} toolCallCount={2} />
				<WorkActivityContent>Ran tests, edited theme.css</WorkActivityContent>
			</WorkActivity>,
		);

		const trigger = container.querySelector(
			"button.cline-chat-work-trigger",
		) as HTMLButtonElement;
		expect(trigger.textContent).toContain(
			"Worked for 1m 5s and made 2 tool calls",
		);
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		const panel = document.getElementById(
			trigger.getAttribute("aria-controls") ?? "",
		);
		expect(panel?.getAttribute("data-state")).toBe("closed");
		// Collapsed content stays lazy until first opened.
		expect(panel?.textContent).not.toContain("Ran tests");

		await act(async () => trigger.click());
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(panel?.getAttribute("data-state")).toBe("open");
		expect(panel?.textContent).toContain("Ran tests, edited theme.css");
		// Expanded rows sit at transcript level — no rail or extra indent.
		const content = panel?.querySelector(".cline-chat-work-content");
		expect(content).not.toBeNull();
		expect(content?.classList.contains("cline-chat-panel-rail")).toBe(false);

		await act(async () => trigger.click());
		expect(panel?.getAttribute("data-state")).toBe("closed");
	});

	it("offers a scroll-to-latest action after the reader moves away", async () => {
		await render(
			<Conversation>
				<ConversationViewport>
					<ConversationContent>Long conversation</ConversationContent>
				</ConversationViewport>
				<ConversationScrollButton />
			</Conversation>,
		);

		const viewport = container.querySelector(
			".cline-chat-conversation-viewport",
		) as HTMLDivElement;
		const scrollTo = vi.fn();
		Object.defineProperties(viewport, {
			clientHeight: { configurable: true, value: 100 },
			scrollHeight: { configurable: true, value: 500 },
			scrollTop: { configurable: true, value: 0, writable: true },
			scrollTo: { configurable: true, value: scrollTo },
		});

		await act(async () => viewport.dispatchEvent(new Event("scroll")));
		const button = container.querySelector(
			'button[aria-label="Scroll to latest message"]',
		) as HTMLButtonElement;
		expect(button).not.toBeNull();

		await act(async () => button.click());
		expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 500 });

		viewport.scrollTop = 300;
		await act(async () => viewport.dispatchEvent(new Event("scroll")));
		expect(
			container.querySelector('button[aria-label="Scroll to latest message"]'),
		).toBeNull();

		viewport.scrollTop = 100;
		await act(async () => viewport.dispatchEvent(new Event("scroll")));
		expect(
			container.querySelector('button[aria-label="Scroll to latest message"]'),
		).not.toBeNull();
	});

	it("resets conversation state when its React key changes", async () => {
		const transcript = (conversationKey: string) => (
			<Conversation key={conversationKey}>
				<ConversationViewport>
					<ConversationContent>
						Conversation {conversationKey}
					</ConversationContent>
				</ConversationViewport>
				<ConversationScrollButton />
			</Conversation>
		);
		await render(transcript("session-a"));

		const firstViewport = container.querySelector(
			".cline-chat-conversation-viewport",
		) as HTMLDivElement;
		Object.defineProperties(firstViewport, {
			clientHeight: { configurable: true, value: 100 },
			scrollHeight: { configurable: true, value: 500 },
			scrollTop: { configurable: true, value: 0, writable: true },
		});

		await act(async () => firstViewport.dispatchEvent(new Event("scroll")));
		expect(
			container.querySelector('button[aria-label="Scroll to latest message"]'),
		).not.toBeNull();

		await render(transcript("session-b"));

		const nextViewport = container.querySelector(
			".cline-chat-conversation-viewport",
		);
		expect(nextViewport).not.toBe(firstViewport);
		expect(
			container.querySelector('button[aria-label="Scroll to latest message"]'),
		).toBeNull();
	});
});
