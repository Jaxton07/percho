import { goalElapsedMs, type LanSessionGoal } from "@percho/shared";
import { useEffect, useId, useRef, useState } from "react";
import { t } from "../i18n";
import { useLanStore } from "../store";

function GoalClock({ goal, connected }: { goal: LanSessionGoal; connected: boolean }) {
	const offset = useLanStore((state) => state.serverClockOffset);
	const [now, setNow] = useState(Date.now);
	const accruing = connected && goal.status === "active" && goal.runningSince !== undefined;
	useEffect(() => {
		if (!accruing) return;
		const tick = () => setNow(Date.now());
		tick();
		const timer = setInterval(tick, 250);
		return () => clearInterval(timer);
	}, [accruing]);
	const seconds = Math.floor(goalElapsedMs(goal, now + offset) / 1000);
	return (
		<time dateTime={`PT${seconds}S`} className="lan-goal-time">
			{t("goal.elapsed", {
				hours: Math.floor(seconds / 3600),
				minutes: Math.floor(seconds / 60) % 60,
				seconds: seconds % 60,
			})}
		</time>
	);
}

export function GoalPanel({
	sessionId,
	goal,
	open,
	toggle,
}: {
	sessionId: string;
	goal: LanSessionGoal;
	open: boolean;
	toggle: () => void;
}) {
	const detail = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const connected = useLanStore((state) => state.status === "connected");
	const remoteControl = useLanStore((state) => state.remoteControl);
	const write = useLanStore((state) => state.goalWrites[sessionId]);
	const changeGoal = useLanStore((state) => state.changeGoal);
	const active = goal.status === "active";
	const status = t(`goal.${goal.status === "active" ? (goal.phase ?? "working") : goal.status}`);
	const control = t(active ? "goal.pause" : "goal.resume");
	const working = write?.state === "sending" || write?.state === "refreshing";
	const notice =
		write?.goalId !== goal.id
			? null
			: write.state === "failed"
				? t("goal.failed")
				: write.state === "unknown" || (write.state === "refreshing" && write.uncertain)
					? t("goal.unknown")
					: null;
	return (
		<section
			className="lan-progress-card lan-goal"
			data-open={open}
			data-status={goal.status}
			aria-label={t("goal.title")}
			aria-busy={working}
			onKeyDown={(event) => {
				if (!open || event.key !== "Escape" || event.nativeEvent.isComposing) return;
				event.preventDefault();
				toggle();
				trigger.current?.focus({ preventScroll: true });
			}}
		>
			<div className="lan-goal-header">
				<button
					type="button"
					ref={trigger}
					className="lan-progress-head lan-goal-trigger"
					aria-expanded={open}
					aria-controls={detail}
					aria-label={t(open ? "goal.collapse" : "goal.expand")}
					aria-description={status}
					onClick={toggle}
				>
					<svg
						className="lan-goal-target"
						width="18"
						height="18"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.8"
						strokeLinejoin="round"
						strokeLinecap="round"
						aria-hidden="true"
					>
						<path d="M20.8 9.3a9.3 9.3 0 1 1-6.1-6.1" />
						<path d="M16.9 11.1A5 5 0 1 1 12.9 7" />
						<path d="M12 12l6-6m-1 1V4.6l3-3V4h2.4l-3 3H17Z" />
						<circle cx="12" cy="12" r=".8" />
					</svg>
					<span className="lan-goal-status">{status}</span>
					<GoalClock goal={goal} connected={connected} />
				</button>
				{connected && remoteControl && goal.canControl && (
					<button
						type="button"
						className="lan-progress-head lan-goal-control"
						aria-label={control}
						disabled={working}
						onClick={() =>
							void changeGoal(sessionId, { goalId: goal.id, action: active ? "pause" : "resume" })
						}
					>
						<svg
							width="18"
							height="18"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.8"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<circle cx="12" cy="12" r="9.5" />
							{active ? (
								<path d="M10 9v6m4-6v6" strokeWidth="2.1" />
							) : (
								<path d="M10 8.5 15.4 12 10 15.5Z" fill="currentColor" strokeWidth="1.2" />
							)}
						</svg>
					</button>
				)}
			</div>
			<div id={detail} className="lan-progress-reveal" inert={!open}>
				<div className="lan-progress-clip">
					<p className="lan-goal-text">{goal.text ?? t("goal.noText")}</p>
				</div>
			</div>
			{notice && (
				<p className="lan-goal-notice" role="status">
					{notice}
				</p>
			)}
		</section>
	);
}
