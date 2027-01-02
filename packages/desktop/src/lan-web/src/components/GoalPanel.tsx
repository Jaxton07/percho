import { PauseCircleIcon, PlayCircleIcon, TargetIcon } from "@icons";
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
					<TargetIcon className="lan-goal-target" size={18} />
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
						{active ? <PauseCircleIcon size={18} /> : <PlayCircleIcon size={18} />}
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
