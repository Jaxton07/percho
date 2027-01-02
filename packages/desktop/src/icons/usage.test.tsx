import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CheckIcon, CloseIcon, CopyIcon, SuccessBadgeIcon } from "@icons";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { expect, it } from "vitest";

it("sizing and semantic color are set by the caller; icons are decorative", () => {
	for (const Icon of [CloseIcon, CopyIcon, CheckIcon]) {
		const markup = renderToStaticMarkup(<Icon size={16} className="text-ink-faint" />);
		expect(markup).toContain('width="16" height="16"');
		expect(markup).toContain('class="text-ink-faint"');
		expect(markup).toContain('aria-hidden="true"');
		expect(markup).toContain("currentColor");
	}
});

it("success badge shares the check stroke", () => {
	const checkPath = renderToStaticMarkup(<CheckIcon />).match(/<path [^>]*>/)?.[0];
	expect(checkPath).toBeDefined();
	expect(renderToStaticMarkup(<SuccessBadgeIcon />)).toContain(checkPath);
});

// These SVGs render data or illustrations rather than duplicate reusable icons.
const graphics = new Set([
	"chat-presentation/subagent-avatar/SubagentAvatar.tsx",
	"lan-web/src/components/TodoPanel.tsx",
	"renderer/src/components/chat/ActivityStatusRow.tsx",
	"renderer/src/components/chat/TodoPanel.tsx",
	"renderer/src/components/composer/ContextRing.tsx",
	"renderer/src/components/session/UpdateButton.tsx",
]);

it("UI icons come from @icons rather than local SVG or private imports", () => {
	const ui = fileURLToPath(new URL("../", import.meta.url));
	const iconDir = resolve(ui, "icons");
	const violations: string[] = [];
	for (const surface of ["renderer/src", "lan-web/src", "chat-presentation"]) {
		const directory = resolve(ui, surface);
		for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
			if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
			const file = resolve(entry.parentPath, entry.name);
			const name = relative(ui, file).split(sep).join("/");
			const source = ts.createSourceFile(name, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
			function visit(node: ts.Node) {
				if (
					!graphics.has(name) &&
					(ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
					node.tagName.getText(source) === "svg"
				) {
					violations.push(`${name}: inline SVG`);
				}
				if (
					ts.isJsxElement(node) &&
					node.children.some((child) => {
						if (!ts.isJsxText(child)) return false;
						const text = child.text.trim();
						return /^[✕✖✓↗⎇←▶]$/.test(text) || (text === "×" && node.children.length === 1);
					})
				) {
					violations.push(`${name}: text used as an icon`);
				}
				if (
					(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
					node.moduleSpecifier &&
					ts.isStringLiteral(node.moduleSpecifier)
				) {
					const specifier = node.moduleSpecifier.text;
					const target = resolve(dirname(file), specifier);
					if (
						specifier.startsWith("@icons/") ||
						(specifier.startsWith(".") && (target === iconDir || target.startsWith(iconDir + sep)))
					) {
						violations.push(`${name}: import ${specifier} through @icons`);
					}
				}
				ts.forEachChild(node, visit);
			}
			visit(source);
		}
	}
	expect(violations).toEqual([]);
});
