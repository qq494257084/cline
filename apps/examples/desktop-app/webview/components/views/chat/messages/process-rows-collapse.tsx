"use client";

import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";

/**
 * A bulk collapse/expand command broadcast to every process row (tool output,
 * work summary, thinking trace). `version` increments on each toggle so rows
 * react even when `collapsed` returns to a value they have already seen.
 */
export type ProcessRowsCollapseCommand = {
	collapsed: boolean;
	version: number;
};

const ProcessRowsCollapseContext = createContext<ProcessRowsCollapseCommand>({
	collapsed: false,
	version: 0,
});

export function ProcessRowsCollapseProvider({
	children,
	value,
}: {
	children: ReactNode;
	value: ProcessRowsCollapseCommand;
}) {
	return (
		<ProcessRowsCollapseContext.Provider value={value}>
			{children}
		</ProcessRowsCollapseContext.Provider>
	);
}

export function useProcessRowsCollapseCommand(): ProcessRowsCollapseCommand {
	return useContext(ProcessRowsCollapseContext);
}

/**
 * Local disclosure state for a process row that also obeys the bulk command.
 *
 * - Each "collapse/expand all" snaps the row to the commanded state, and rows
 *   mounted after a command adopt it too.
 * - In collapsed mode only the newest row (`isActiveProcessRow`) stays
 *   auto-expanded: the active row opens, and once it is superseded — or the
 *   run ends — it folds away again, keeping at most one open row. Rows the
 *   reader opened or closed by hand are left alone.
 */
export function useProcessRowDisclosure({
	defaultOpen = false,
	isActiveProcessRow = false,
}: {
	defaultOpen?: boolean;
	isActiveProcessRow?: boolean;
} = {}) {
	const { collapsed, version } = useProcessRowsCollapseCommand();
	const [open, setOpen] = useState(version > 0 ? !collapsed : defaultOpen);
	const [userToggled, setUserToggled] = useState(false);
	const handledVersion = useRef(version);

	useEffect(() => {
		if (handledVersion.current === version) return;
		handledVersion.current = version;
		setOpen(!collapsed);
	}, [collapsed, version]);

	// Collapsed mode keeps only the newest row auto-expanded: the active row is
	// opened, every superseded row folds away again. Rows the reader toggled by
	// hand are left alone.
	useEffect(() => {
		if (!collapsed || userToggled) return;
		setOpen(isActiveProcessRow);
	}, [collapsed, isActiveProcessRow, userToggled]);

	const setOpenByUser = useCallback((next: boolean) => {
		setUserToggled(true);
		setOpen(next);
	}, []);

	return { open, setOpen: setOpenByUser };
}
