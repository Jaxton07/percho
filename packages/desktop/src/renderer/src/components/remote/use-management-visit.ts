import type { RemoteConnectionRecord, RemoteRecordCommand, RemoteTokenCommand } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type RemoteProjectEntry, useRemoteConnectionStore } from "../../stores/remote-connection";
import { remoteAvailability } from "./remote-availability";

type Dialog =
	| { type: "add" }
	| { type: "details"; record: RemoteConnectionRecord }
	| { type: "project"; entry: RemoteProjectEntry }
	| {
			type: "stop" | "remove";
			record: RemoteConnectionRecord;
			command: RemoteRecordCommand;
	  }
	| { type: "target"; record: RemoteConnectionRecord; command: RemoteTokenCommand }
	| { type: "operations" }
	| { type: "reset"; token: string };
// A confirmation shown in a previous visit must not reopen on return.
const shownTokens = new Set<string>();
function observedConfirmations(store: ReturnType<typeof useRemoteConnectionStore.getState>) {
	const confirmations = new Map<string, { record: RemoteConnectionRecord; token: string }>();
	for (const record of store.catalog.records) {
		const status = remoteAvailability(store, record.connectionId).status;
		if (!status?.targetConfirmation) continue;
		const { token } = status.targetConfirmation;
		confirmations.set(JSON.stringify([status.epoch, record.connectionId, status.generation, token]), {
			record,
			token,
		});
	}
	return confirmations;
}
/** Detached visits may settle in the connection store, but cannot start another UI action. */
export function useManagementVisit(store: ReturnType<typeof useRemoteConnectionStore.getState>) {
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [error, setError] = useState("");
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	const [working, setWorking] = useState(false);
	const dialogRef = useRef(dialog);
	dialogRef.current = dialog;
	const workRef = useRef<symbol | null>(null);
	const rowWork = useRef(new Map<string, symbol>());
	useLayoutEffect(() => {
		const rows = rowWork.current;
		return () => {
			const child = dialogRef.current;
			dialogRef.current = null;
			workRef.current = null;
			rows.clear();
			if (child?.type === "project") child.entry.cancelValidation();
		};
	}, []);
	const [initialConfirmations] = useState(() => observedConfirmations(store));
	useEffect(() => {
		let next: Dialog | undefined;
		for (const [key, confirmation] of observedConfirmations(store)) {
			if (shownTokens.has(key)) continue;
			shownTokens.add(key);
			if (shownTokens.size > 128) {
				const oldest = shownTokens.values().next().value;
				if (oldest) shownTokens.delete(oldest);
			}
			if (
				next ||
				initialConfirmations.has(key) ||
				dialogRef.current ||
				document.querySelectorAll('[role="dialog"][aria-modal="true"]').length > 1
			)
				continue;
			try {
				next = {
					type: "target",
					record: confirmation.record,
					command: { ...store.capture(confirmation.record.connectionId), token: confirmation.token },
				};
			} catch {
				/* state changed before capture */
			}
		}
		if (next) setDialog(next);
	}, [store, initialConfirmations]);
	const run = async (action: () => Promise<void>, close = false) => {
		if (workRef.current) return;
		const originalDialog = dialog;
		const work = Symbol();
		workRef.current = work;
		const closeOriginal = () =>
			setDialog((currentDialog) => (currentDialog === originalDialog ? null : currentDialog));
		setWorking(true);
		setError("");
		try {
			await action();
			if (close && workRef.current === work) closeOriginal();
		} catch (e) {
			if (workRef.current === work && dialogRef.current === originalDialog)
				setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (workRef.current === work) {
				workRef.current = null;
				setWorking(false);
			}
		}
	};
	const start = (record: RemoteConnectionRecord, action: () => Promise<void>) => {
		const { connectionId } = record;
		const work = Symbol();
		rowWork.current.set(connectionId, work);
		setRowErrors((errors) => ({ ...errors, [connectionId]: "" }));
		void Promise.resolve()
			.then(action)
			.catch((e: unknown) => {
				if (rowWork.current.get(connectionId) !== work) return;
				const latest = remoteAvailability(useRemoteConnectionStore.getState(), connectionId);
				const message = e instanceof Error ? e.message : String(e);
				const reason = latest.failure?.error;
				if (!reason || !message.includes(reason)) {
					setRowErrors((errors) => ({ ...errors, [connectionId]: message }));
				}
			})
			.finally(() => {
				if (rowWork.current.get(connectionId) === work) rowWork.current.delete(connectionId);
			});
	};
	const closeDialog = () => {
		if (working) return;
		setDialog(null);
		setError("");
	};
	const confirm = (type: "stop" | "remove", record: RemoteConnectionRecord) => {
		try {
			setDialog({ type, record, command: store.capture(record.connectionId) });
		} catch (e) {
			setError(String(e));
		}
	};
	const pendingDialog = (record: RemoteConnectionRecord) => {
		const pending = remoteAvailability(store, record.connectionId).status?.targetConfirmation;
		if (!pending) return;
		try {
			setDialog({
				type: "target",
				record,
				command: { ...store.capture(record.connectionId), token: pending.token },
			});
		} catch (e) {
			setError(String(e));
		}
	};
	const targetStatus =
		dialog?.type === "target" ? remoteAvailability(store, dialog.record.connectionId).status : undefined;
	const pendingTarget =
		dialog?.type === "target" &&
		targetStatus?.epoch === dialog.command.epoch &&
		targetStatus?.generation === dialog.command.generation &&
		targetStatus?.targetConfirmation?.token === dialog.command.token
			? targetStatus.targetConfirmation
			: undefined;
	const connectRecord = (record: RemoteConnectionRecord) => {
		const latest = remoteAvailability(useRemoteConnectionStore.getState(), record.connectionId);
		if (!latest.pending && latest.status?.state !== "connected")
			start(record, () => store.connect(record.connectionId));
	};

	const add = async (alias: string) => {
		if (dialog?.type !== "add") return;
		const id = await store.add(alias);
		if (dialogRef.current !== dialog) return;
		setDialog(null);
		const record = useRemoteConnectionStore.getState().catalog.records.find((r) => r.connectionId === id);
		if (record) connectRecord(record);
	};
	return {
		dialog,
		setDialog,
		working,
		error,
		setError,
		rowErrors,
		run,
		start,
		closeDialog,
		confirm,
		pendingDialog,
		pendingTarget,
		connectRecord,
		add,
	};
}
