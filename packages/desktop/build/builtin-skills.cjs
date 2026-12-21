// Share the exact desktop Skill allowlist with release verification.
module.exports = async () => {
	const { desktopSkills } = await import("../../../scripts/builtin-skills.mjs");
	return {
		extraResources: [
			{
				from: "../backend/skills",
				to: "skills",
				filter: Object.entries(desktopSkills).flatMap(([name, assets]) =>
					["SKILL.md", ...assets].map((asset) => `${name}/${asset}`),
				),
			},
		],
	};
};
