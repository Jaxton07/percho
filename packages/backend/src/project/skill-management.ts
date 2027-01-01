import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import {
	type ComposerDocument,
	type LoadedSkill,
	parseComposerDocument,
	SKILL_UNAVAILABLE,
} from "@percho/shared";
import { JsonStore } from "../json-store";
import { pathKey, skillIdentity, skillIdForIdentity } from "./skill-identity";

function packagedSource(path: string): { key: string; directory: boolean } | undefined {
	try {
		const real = realpathSync(path);
		return { key: pathKey(real), directory: statSync(real).isDirectory() };
	} catch {
		return undefined;
	}
}

function isWithin(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export class SkillManagement {
	private readonly store: JsonStore<string[]>;
	private disabled: ReadonlySet<string> = new Set();
	readonly ready: Promise<void>;
	readError?: string;

	constructor(agentDir: string) {
		this.store = new JsonStore({
			path: join(agentDir, "disabled-skills.json"),
			defaultValue: (): string[] => [],
			parse(raw): string[] {
				const paths: unknown = JSON.parse(raw);
				if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string" && isAbsolute(path))) {
					throw new Error("Invalid disabled skill paths");
				}
				return paths;
			},
		});
		this.ready = this.store.readStrict().then(
			(paths) => {
				this.disabled = new Set(paths);
			},
			(error) => {
				// Do not silently re-enable user skills on corruption, or block unrelated sessions.
				this.readError = `Cannot load disabled-skills.json: ${String(error)}`;
			},
		);
	}

	savedDisabled(): ReadonlySet<string> {
		return this.disabled;
	}

	async setEnabled(validate: () => string, enabled: boolean): Promise<void> {
		const next = await this.store.update((paths) => {
			// Resolve again inside the serialized update: a queued write must not follow a retargeted link.
			const identity = validate();
			const disabled = new Set(paths);
			if (enabled) disabled.delete(identity);
			else disabled.add(identity);
			return [...disabled];
		});
		this.disabled = new Set(next);
	}
}

type Skill = LoadSkillsResult["skills"][number];
type SkillEntry = { skill: Skill; identity: string; id: string; packaged: boolean };

/** A session's discovery result, saved choices and the subset already exposed to the SDK. */
export class SessionSkills {
	private entries: SkillEntry[] = [];
	private appliedDisabled: ReadonlySet<string>;
	private appliedSkills: Skill[] = [];

	constructor(
		readonly management: SkillManagement,
		private readonly packagedPaths: string[],
	) {
		this.appliedDisabled = management.savedDisabled();
	}

	snapshot({ diagnostics }: LoadSkillsResult): LoadSkillsResult {
		const message = this.management.readError;
		return {
			skills: this.appliedSkills,
			diagnostics: message
				? [...diagnostics, { type: "warning", message, path: "disabled-skills.json" }]
				: diagnostics,
		};
	}

	managedSkills(): LoadedSkill[] {
		const disabled = this.management.savedDisabled();
		return this.entries
			.filter((entry) => !entry.packaged && this.isCurrent(entry))
			.map(({ skill, identity, id }) => ({
				id,
				enabled: !disabled.has(identity),
				loaded: this.appliedSkills.includes(skill),
				name: skill.name,
				description: skill.description,
				path: skill.filePath,
				scope: skill.sourceInfo.scope,
				source: skill.sourceInfo.source,
				disableModelInvocation: skill.disableModelInvocation,
			}));
	}

	async setSkillEnabled(id: string, enabled: boolean, check: (skill: Skill) => void): Promise<void> {
		await this.management.setEnabled(() => {
			const entry = this.entries.find((candidate) => candidate.id === id);
			if (!entry || entry.packaged || !this.isCurrent(entry)) {
				throw new Error("Skill is no longer available to manage; refresh the skill list.");
			}
			check(entry.skill);
			return entry.identity;
		}, enabled);
	}

	/** Re-check at SDK admission: the user can change a switch while files or auth are being read. */
	invocationGuard(text: string, document?: ComposerDocument): (() => void) | undefined {
		const name = /^\/skill:(\S+)/.exec(text)?.[1];
		const command = name && this.entries.find((entry) => entry.skill.name === name);
		const references = document
			? parseComposerDocument(document).parts.filter((part) => part.type === "skill")
			: [];
		// Unknown commands still pass through to the SDK.
		if (!command && !references.length) return;
		const selected = references.map((part) => ({
			label: part.label,
			entry: this.entries.find((entry) => entry.id === part.id),
		}));
		if (command) selected.push({ label: command.skill.name, entry: command });
		return () => {
			for (const { label, entry } of selected) {
				if (
					!entry ||
					!this.appliedSkills.includes(entry.skill) ||
					!this.isAvailable(entry, this.management.savedDisabled())
				)
					throw new Error(`${SKILL_UNAVAILABLE}${label}`);
			}
		};
	}

	availableSkills(): Skill[] {
		// Disable immediately. Re-enabled skills only return when the SDK can expand them.
		return this.select(this.management.savedDisabled()).filter((skill) => this.appliedSkills.includes(skill));
	}

	needsSkillRefresh(): boolean {
		const saved = this.management.savedDisabled();
		return (
			saved !== this.appliedDisabled &&
			this.entries.some(
				({ packaged, identity }) => !packaged && saved.has(identity) !== this.appliedDisabled.has(identity),
			)
		);
	}

	refreshSkills(): boolean {
		this.appliedDisabled = this.management.savedDisabled();
		return this.apply(this.select(this.appliedDisabled));
	}

	discover(skills: Skill[], reload: boolean): void {
		const packagedSources = this.packagedPaths.map(packagedSource).filter((source) => source !== undefined);
		this.entries = skills.flatMap((skill) => {
			const identity = skillIdentity(skill.filePath);
			if (!identity) return [];
			const packaged = packagedSources.some(({ key, directory }) =>
				directory ? isWithin(key, identity) : key === identity,
			);
			if (this.management.readError && !packaged) return [];
			return [
				{
					skill,
					identity,
					id: skillIdForIdentity(identity),
					packaged,
				},
			];
		});
		// Extensions may add paths mid-run. Don't apply pending switches to a busy session.
		if (reload) this.refreshSkills();
		else this.apply(this.select(this.appliedDisabled));
	}

	private isCurrent({ skill, identity }: SkillEntry): boolean {
		return skillIdentity(skill.filePath) === identity;
	}

	private isAvailable(entry: SkillEntry, disabled: ReadonlySet<string>): boolean {
		return (entry.packaged || !disabled.has(entry.identity)) && this.isCurrent(entry);
	}

	private select(disabled: ReadonlySet<string>): Skill[] {
		return this.entries.filter((entry) => this.isAvailable(entry, disabled)).map(({ skill }) => skill);
	}

	private apply(skills: Skill[]): boolean {
		if (
			skills.length === this.appliedSkills.length &&
			skills.every((skill, i) => this.appliedSkills[i] === skill)
		) {
			return false;
		}
		this.appliedSkills = skills;
		return true;
	}
}
