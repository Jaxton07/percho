// Share the exact desktop Skill allowlist with release verification.
module.exports = async () => {
	const { builtinSkillPaths, desktopSkills } = await import("../../../scripts/builtin-skills.mjs");
	return {
		extraResources: [
			{
				from: "../backend/skills",
				to: "skills",
				filter: builtinSkillPaths(desktopSkills),
			},
		],
	};
};
