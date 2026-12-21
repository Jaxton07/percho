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

export async function readBuiltinSkills(root, skills = videoSkills) {
	const files = new Map();
	if (!(await lstat(root)).isDirectory()) throw new Error(`Invalid Skill directory: ${root}`);
	for (const [name, assets] of Object.entries(skills)) {
		const paths = ["SKILL.md", ...assets];
		for (const dir of new Set(paths.map((asset) => dirname(join(root, name, asset)))))
			if (!(await lstat(dir)).isDirectory()) throw new Error(`Invalid Skill directory: ${dir}`);
		for (const asset of paths) {
			const key = `${name}/${asset}`;
			const file = join(root, key);
			if (!(await lstat(file)).isFile()) throw new Error(`Invalid Skill file: ${file}`);
			const body = await readFile(file, "utf8");
			if (!body.trim()) throw new Error(`Empty Skill file: ${file}`);
			files.set(key, body);
		}
		const entry = files.get(`${name}/SKILL.md`);
		for (const asset of assets)
			if (!entry.includes(`](${asset})`)) throw new Error(`Missing Skill reference: ${name}/${asset}`);
	}
	return files;
}

export async function stageBuiltinSkills(source, stage) {
	for (const [name, content] of await readBuiltinSkills(source)) {
		const file = join(stage, "skills", name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, content);
	}
}
