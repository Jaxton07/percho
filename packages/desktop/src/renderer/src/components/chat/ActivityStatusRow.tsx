import { useId, useState } from "react";
import {
	BAND,
	ENVELOPE,
	useActivityStatusPlayback,
} from "../../../../chat-presentation/use-activity-status-playback";
import { useI18nStore, useT } from "../../i18n";
import { type ActivityStatus, translateActivityStatus } from "./activity-status";
import { MAX_PARTICLES, PARTICLE_SPACING, particleGroups, SHOW_PARTICLES } from "./activity-status-animation";
import "./activity-status.css";

interface ActivityStatusRowProps {
	status: ActivityStatus;
	thinkingId?: string;
	hasRunningTool?: boolean;
	scope?: string;
}

export function ActivityStatusRow({
	status,
	thinkingId,
	hasRunningTool = false,
	scope,
}: ActivityStatusRowProps) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const [fieldWidth, setFieldWidth] = useState(0);
	const { current, isStatic, root, words, label, svg, lens, highlight } = useActivityStatusPlayback({
		status,
		translate: t,
		language,
		thinkingId,
		hasRunningTool,
		scope,
		onFieldWidth: setFieldWidth,
	});
	const count =
		fieldWidth > 0
			? Math.ceil(
					Math.min(MAX_PARTICLES, Math.max(48, Math.round(fieldWidth / PARTICLE_SPACING))) /
						particleGroups().length,
				)
			: 0;
	const id = useId().replace(/:/g, "");
	const shapeId = `activity-shape-${id}`;
	const gradientId = `activity-gradient-${id}`;
	const maskId = `activity-mask-${id}`;
	const text = translateActivityStatus(current, t);
	return (
		<span ref={root} className="activity-status" data-static={isStatic ? "" : undefined}>
			<span ref={words} className="activity-status-words">
				<span
					ref={label}
					className={`activity-status-label font-bold text-ink-working ${current.kind === "legacy" ? "font-mono text-ui-13" : "text-ui-14"}`}
				>
					{text}
				</span>
			</span>
			{SHOW_PARTICLES && (
				<svg ref={svg} aria-hidden="true" className="status-particles text-ink" fill="currentColor">
					<defs>
						<g id={shapeId}>
							{particleGroups().map((group) => (
								<g key={group[0]?.x}>
									{group.slice(0, count).map((p) => (
										<circle key={p.x} cx={p.x} cy={p.y} r={p.r} opacity={p.opacity} />
									))}
								</g>
							))}
						</g>
						<linearGradient id={gradientId}>
							{ENVELOPE.map(({ offset, alpha }) => (
								<stop key={offset} offset={offset} stopColor="white" stopOpacity={alpha} />
							))}
						</linearGradient>
						<mask
							id={maskId}
							maskUnits="userSpaceOnUse"
							maskContentUnits="userSpaceOnUse"
							x="0"
							y="0"
							width="100%"
							height="24"
							style={{ maskType: "alpha" }}
						>
							<rect
								ref={lens}
								x="0"
								y="0"
								width={BAND}
								height="24"
								fill={`url(#${gradientId})`}
								style={{ transform: `translateX(-${BAND}px)` }}
							/>
						</mask>
					</defs>
					<use href={`#${shapeId}`} className="activity-status-base" />
					<use
						ref={highlight}
						href={`#${shapeId}`}
						className="activity-status-highlight"
						mask={`url(#${maskId})`}
					/>
				</svg>
			)}
		</span>
	);
}
