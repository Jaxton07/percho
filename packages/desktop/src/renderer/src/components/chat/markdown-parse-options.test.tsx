import MarkdownRender from "markstream-react/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { markdownParseOptions } from "./markdown-parse-options";

function renderMarkup(content: string, final = true) {
	return renderToStaticMarkup(
		createElement(MarkdownRender, {
			content,
			final,
			parseOptions: markdownParseOptions,
			renderCodeBlocksAsPre: true,
		}),
	);
}

function renderCode(content: string, final = true) {
	return renderMarkup(content, final).match(/<code[^>]*>([\s\S]*?)<\/code>/)?.[1];
}

function renderLanguage(content: string, final = true) {
	return renderMarkup(content, final).match(/data-language="([^"]*)"/)?.[1];
}

it("持续输出带下划线的标识符时保持原文，且不阻塞每次解析", () => {
	const text = "PERF_PARENT_STREAM ".repeat(400);
	renderMarkup("warm up", false);
	const times: number[] = [];
	for (let index = 0; index < 3; index++) {
		// Each update is new input, as in a stream; do not measure a cached identical parse.
		const content = text + index;
		const start = performance.now();
		const markup = renderMarkup(content, false);
		times.push(performance.now() - start);
		expect(markup).toContain(content);
	}
	// Leave room for CI scheduling; the original parser takes ~170ms warm on this input.
	expect(times.sort((a, b) => a - b)[1]).toBeLessThan(100);
});

describe.each([false, true])("流式与完成态的行内语义（final=%s）", (final) => {
	it("保留强调、加粗、删除线及下划线强调", () => {
		const markup = renderMarkup("**bold** *italic* ~~gone~~ _under_", final);
		expect(markup).toMatch(/<strong\b[^>]*>[\s\S]*?bold[\s\S]*?<\/strong>/);
		expect(markup).toMatch(/<em\b[^>]*>[\s\S]*?italic[\s\S]*?<\/em>/);
		expect(markup).toMatch(/<del\b[^>]*>[\s\S]*?gone[\s\S]*?<\/del>/);
		expect(markup).toMatch(/<em\b[^>]*>[\s\S]*?under[\s\S]*?<\/em>/);
	});
	it("不把转义符号或标识符当作强调", () => {
		const markup = renderMarkup(String.raw`\*literal\* snake_case foo__bar`, final);
		expect(markup).toContain("*literal* snake_case foo__bar");
		expect(markup).not.toMatch(/<(?:em|strong)\b/);
	});
	it("公式仍被解析，代码和链接中的下划线及美元符不串入公式", () => {
		const markup = renderMarkup("`code_with_$x$` [link](https://example.test/a_b) $x_1$ \\(x_2\\)", final);
		expect(markup).toMatch(/<code\b[^>]*>code_with_\$x\$<\/code>/);
		expect(markup).toContain('href="https://example.test/a_b"');
		expect(markup).toContain('<annotation encoding="application/x-tex">x_1</annotation>');
		expect(markup).toContain('<annotation encoding="application/x-tex">x_2</annotation>');
	});
	it("图片中的美元符保持为替代文本，不吞掉后面的公式", () => {
		const markup = renderMarkup("![formula $x_1$](https://example.test/a_b.png) $y_2$", final);
		expect(markup).toContain('src="https://example.test/a_b.png"');
		expect(markup).toContain('alt="formula $x_1$"');
		expect(markup).not.toContain('<annotation encoding="application/x-tex">x_1</annotation>');
		expect(markup).toContain('<annotation encoding="application/x-tex">y_2</annotation>');
	});
});

describe("代码块末尾换行", () => {
	it.each(["`", "~"])("%s 围栏只去掉一次行结束符", (marker) => {
		const fence = marker.repeat(3);
		expect(renderCode(`${fence}js\nconst value = 1;\n${fence}`)).toBe("const value = 1;");
		expect(renderCode(`${fence}js\nfirst\nsecond\n${fence}`)).toBe("first\nsecond");
		expect(renderCode(`${fence}js\nfirst\n\n\n${fence}`)).toBe("first\n\n");
	});

	it("支持 Windows 换行和空代码块", () => {
		expect(renderCode("```js\r\nfirst\r\n\r\n```")).toBe("first\n");
		expect(renderCode("```js\n```")).toBe("");
	});

	it("流式代码尚未闭合时保留换行，闭合后去掉一次", () => {
		expect(renderCode("```js\nfirst\n", false)).toBe("first\n");
		expect(renderCode("```js\nfirst\nsecond", false)).toBe("first\nsecond");
		expect(renderCode("```js\nfirst\n\n```", false)).toBe("first\n");
	});

	it("处理引用和列表内的代码块", () => {
		expect(renderCode("> ```js\n> first\n> \n> ```")).toBe("first\n");
		expect(renderCode("- item\n\n  ```js\n  first\n  ```")).toBe("first");
	});

	it("流式围栏尚未进入正文时不暴露半截语言名，进入正文或闭合后恢复", () => {
		expect(renderLanguage("```ma", false)).toBe("plaintext");
		expect(renderLanguage("```markdown\n", false)).toBe("plaintext");
		expect(renderLanguage("```markdown\n这是一行 markdown 块", false)).toBe("markdown");
		expect(renderLanguage("```markdown\n```", false)).toBe("markdown");
	});
});
