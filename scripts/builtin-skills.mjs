import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Runtime resources only. Never stage a checkout's caches, samples or dependency tree.
export const videoSkills = {
	"video-creation": ["references/production.md", "scripts/render.mjs"],
	"video-understanding": ["references/review.md", "scripts/frames.mjs"],
};

export const desktopSkills = {
	...videoSkills,
	"percho-schedule": ["time-rules.md"],
};

export function builtinSkillPaths(skills) {
	return Object.entries(skills).flatMap(([name, assets]) =>
		["SKILL.md", ...assets].map((asset) => `${name}/${asset}`),
	);
}

export async function readBuiltinSkills(root, skills) {
	const paths = builtinSkillPaths(skills);
	const files = new Map();
	for (const dir of new Set([root, ...paths.map((path) => dirname(join(root, path)))]))
		if (!(await lstat(dir)).isDirectory()) throw new Error(`Invalid Skill directory: ${dir}`);
	for (const path of paths) {
		const file = join(root, path);
		if (!(await lstat(file)).isFile()) throw new Error(`Invalid Skill file: ${file}`);
		const body = await readFile(file, "utf8");
		if (!body.trim()) throw new Error(`Empty Skill file: ${file}`);
		files.set(path, body);
	}
	for (const [name, assets] of Object.entries(videoSkills)) {
		const entry = files.get(`${name}/SKILL.md`);
		if (!entry) continue;
		for (const asset of assets)
			if (!entry.includes(`](${asset})`)) throw new Error(`Missing Skill reference: ${name}/${asset}`);
	}
	return files;
}

export async function stageBuiltinSkills(source, stage, skills) {
	for (const [name, content] of await readBuiltinSkills(source, skills)) {
		const file = join(stage, "skills", name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, content);
	}
}
