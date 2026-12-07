"use client";

import { RotateCcw, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	CONTEXT_WINDOW_PRESETS,
	normalizeContextWindowTokens,
} from "@/lib/session-context-window";

/**
 * Per-conversation context window budget. Overrides the provider/model catalog
 * limit for this conversation only, which is what the auto-compaction budget
 * and the usage ring are measured against.
 */
export function ContextWindowControl({
	value,
	catalogContextWindow,
	disabled = false,
	onChange,
}: {
	value?: number;
	catalogContextWindow?: number;
	disabled?: boolean;
	onChange: (tokens: number | null) => void;
}) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState("");
	useEffect(() => {
		if (open) {
			setDraft(value ? String(value) : "");
		}
	}, [open, value]);
	const effective = value ?? catalogContextWindow;
	const apply = () => {
		const tokens = normalizeContextWindowTokens(draft);
		if (tokens === undefined) {
			return;
		}
		onChange(tokens);
		setOpen(false);
	};
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<Button
					aria-label={
						value
							? `Context window: ${value.toLocaleString()} tokens (this conversation)`
							: "Set context window for this conversation"
					}
					className="size-7 shrink-0 p-0 text-muted-foreground data-[state=open]:bg-surface-hover opacity-65 hover:opacity-100"
					disabled={disabled}
					size="icon-sm"
					title={
						value
							? `This conversation: ${value.toLocaleString()} tokens`
							: catalogContextWindow
								? `Provider default: ${catalogContextWindow.toLocaleString()} tokens`
								: "Set a context window budget for this conversation"
					}
					type="button"
					variant="text"
				>
					<SlidersHorizontal className="size-3.5" />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className="w-72 p-3"
				side="top"
				sideOffset={8}
			>
				<div className="flex flex-col gap-2">
					<p className="text-xs font-medium">Context window (tokens)</p>
					<p className="text-[11px] leading-relaxed text-muted-foreground">
						{value
							? `This conversation is capped at ${value.toLocaleString()} tokens. Context is compacted automatically as it fills.`
							: catalogContextWindow
								? `Using the model's default of ${catalogContextWindow.toLocaleString()} tokens.`
								: "No default is known for this model. Set a budget to enable context compaction."}
					</p>
					<div className="flex gap-1.5">
						<Input
							aria-label="Context window in tokens"
							autoFocus
							className="h-8 flex-1 font-mono text-sm"
							inputMode="numeric"
							min={0}
							onChange={(event) => setDraft(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									apply();
								}
							}}
							placeholder="e.g. 200000"
							type="number"
							value={draft}
						/>
						<Button
							disabled={normalizeContextWindowTokens(draft) === undefined}
							onClick={apply}
							size="sm"
							type="button"
						>
							Apply
						</Button>
					</div>
					<div className="flex flex-wrap gap-1">
						{CONTEXT_WINDOW_PRESETS.map((preset) => (
							<Button
								className="h-6 px-2 text-[11px] font-mono"
								key={preset.tokens}
								onClick={() => onChange(preset.tokens)}
								size="sm"
								type="button"
								variant={value === preset.tokens ? "secondary" : "outline"}
							>
								{preset.label}
							</Button>
						))}
					</div>
					{value ? (
						<Button
							className="justify-start gap-1.5 px-0 text-[11px]"
							onClick={() => {
								onChange(null);
								setOpen(false);
							}}
							size="sm"
							type="button"
							variant="text"
						>
							<RotateCcw className="size-3" />
							Reset to model default
							{effective ? ` (${effective.toLocaleString()})` : ""}
						</Button>
					) : null}
				</div>
			</PopoverContent>
		</Popover>
	);
}
