import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { openPage, start, stop } from "./instance.mjs";
import { prepare } from "./prepare.mjs";

const source = [
	"flowchart TD",
	"subgraph G[Grouped nodes]",
	"A[Default node] --> B[Class styled node]:::highlight",
	"A --> C[Explicitly styled node]",
	"end",
	"A --> R(Rounded in source)",
	...Array.from({ length: 5 }, (_, i) => `A --> N${i}[Wide test branch ${i}]`),
	"classDef highlight fill:#d1fae5,stroke:#047857",
	"style C fill:#ffedd5,stroke:#c2410c",
].join("\n");

const name = "Private Mermaid preview fixture";
const prompt = "Show the private Mermaid test diagrams";
const authoredHeading = "Authored dark diagram";
const markdown = [
	`\`\`\`mermaid\n${source}\n\`\`\``,
	`### ${authoredHeading}\n\n\`\`\`mermaid\n%%{init: {"theme":"dark"}}%%\n${source}\n\`\`\``,
].join("\n\n");

function diagram(svg) {
	if (!svg) return null;
	const port = svg.closest("[data-mermaid-wrapper]").parentElement;
	const bounds = svg.getBoundingClientRect();
	const viewport = port.getBoundingClientRect();
	const panel = svg.closest(".mermaid-modal-panel")?.getBoundingClientRect();
	const node = (text) => [...svg.querySelectorAll(".node")].find((item) => item.textContent.trim() === text);
	const paint = (shape) => {
		const style = getComputedStyle(shape);
		return { fill: style.fill, stroke: style.stroke };
	};
	const luminance = (color) => {
		const channels = color
			.match(/\d+/g)
			.slice(0, 3)
			.map((channel) => {
				const s = Number(channel) / 255;
				return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			});
		return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
	};
	const token = document.createElementNS("http://www.w3.org/2000/svg", "g");
	svg.append(token);
	const expected = (fill, stroke) => {
		token.style.fill = `var(--color-${fill})`;
		token.style.stroke = `var(--color-${stroke})`;
		return paint(token);
	};
	try {
		const regular = node("Default node");
		const shape = (text) => node(text).querySelector(".label-container");
		const cluster = svg.querySelector(".cluster > rect");
		const roundness = (element) => {
			const { rx, ry } = getComputedStyle(element);
			return [rx, ry];
		};
		const authored = shape("Rounded in source");
		const card = svg.closest(".mermaid-block");
		const defaultNode = paint(shape("Default node"));
		const label = getComputedStyle(regular.querySelector("text")).fill;
		const light = luminance(label);
		const background = luminance(defaultNode.fill);
		return {
			width: bounds.width,
			height: bounds.height,
			visibleHeight: Math.min(bounds.bottom, viewport.bottom) - Math.max(bounds.top, viewport.top),
			modalCenter: panel && (panel.top + panel.bottom) / 2,
			windowCenter: innerHeight / 2,
			defaultNode,
			label,
			labelContrast: (Math.max(light, background) + 0.05) / (Math.min(light, background) + 0.05),
			classNode: paint(shape("Class styled node")),
			styledNode: paint(shape("Explicitly styled node")),
			cluster: paint(cluster),
			corners: [shape("Default node"), shape("Class styled node"), cluster].map(roundness),
			authoredCorners: roundness(authored),
			expectedAuthoredCorners: ["rx", "ry"].map((axis) => `${authored.getAttribute(axis)}px`),
			inlineSurface: card && {
				background: getComputedStyle(card).backgroundColor,
				shadow: getComputedStyle(card).boxShadow,
				fullWidth: Math.abs(card.clientWidth - card.closest(".md-mermaid").clientWidth) <= 1,
				padding: getComputedStyle(port).paddingInline,
			},
			themeNode: expected("hover", "ink-dim"),
			themeCluster: expected("surface", "border-strong"),
		};
	} finally {
		token.remove();
	}
}

test("Mermaid fullscreen fits the SVG, follows app colors by default, and preserves authored themes", {
	skip: process.platform !== "darwin",
	timeout: 360000,
}, async (context) => {
	let preparation = process.env.PERCHO_MERMAID_PREPARATION;
	if (!preparation) {
		const built = await prepare({ signal: context.signal });
		assert.equal(built.ok, true, JSON.stringify(built.failure));
		preparation = built.preparation;
	}
	let requests = 0;
	const mock = createServer(async (request, response) => {
		try {
			assert.equal(++requests, 1);
			assert.equal(request.method, "POST");
			assert.equal(request.url, "/v1/chat/completions");
			let input = "";
			for await (const chunk of request) input += chunk;
			assert(
				JSON.parse(input).messages.some(
					(m) => m.role === "user" && JSON.stringify(m.content).includes(prompt),
				),
			);
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			const send = (delta, finish_reason = null) =>
				response.write(
					`data: ${JSON.stringify({
						id: "private-mermaid-preview",
						object: "chat.completion.chunk",
						created: 1,
						model: "fixture",
						choices: [{ index: 0, delta, finish_reason }],
					})}\n\n`,
				);
			send({ role: "assistant" });
			send({ content: markdown });
			send({}, "stop");
			response.end("data: [DONE]\n\n");
		} catch {
			response.writeHead(400);
			response.end("Private preview only serves its one Mermaid fixture.");
		}
	});
	let instance;
	let client;
	try {
		await new Promise((resolve, reject) => {
			mock.once("error", reject);
			mock.listen(0, "127.0.0.1", resolve);
		});
		const address = mock.address();
		assert.equal(address.address, "127.0.0.1");
		instance = await start({ preparation, timeoutMs: 40000, signal: context.signal });
		assert.equal(instance.phase, "ready", JSON.stringify(instance.failure));
		const page = await openPage(instance.handle);
		client = page.client;
		const storage = await client.eval("window.pi.storageStartupGet()");
		assert.equal(storage.target, page.identity.agentDir);
		assert.equal(storage.target, join(instance.directory, "agent"));
		assert.equal(page.identity.userData, join(instance.directory, "user-data-dev"));
		const sessions = join(storage.target, "sessions");
		const cwd = join(instance.directory, "project");
		const home = join(instance.directory, "home");
		for (const path of [instance.directory, storage.target, page.identity.userData, sessions, cwd, home]) {
			assert.equal(await realpath(path), path);
		}

		const api = "window.pi.forEnvironment({kind:'local'})";
		const call = (method, args) =>
			client.eval(`${api}.${method}(${args === undefined ? "" : JSON.stringify(args)})`);
		async function wait(expression, label) {
			const deadline = Date.now() + 10000;
			do {
				context.signal.throwIfAborted();
				const value = await client.eval(expression);
				if (value) return value;
				await new Promise((resolve) => setTimeout(resolve, 80));
			} while (Date.now() < deadline);
			throw new Error(`Timed out waiting for ${label}`);
		}
		async function click(element) {
			const point = await client.eval(
				`(()=>{const e=${element};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
			);
			await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
			for (const type of ["mousePressed", "mouseReleased"])
				await client.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
		}
		await promisify(execFile)("git", ["init", "-q", cwd], {
			timeout: 4000,
			env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		});
		await call("setCacheWarming", { mode: "off" });
		await call("setChannelWatchEnabled", { enabled: false });
		await call("addCustomProvider", {
			input: {
				id: "mermaid-preview",
				api: "openai-completions",
				apiKey: "fixture-only",
				baseUrl: `http://127.0.0.1:${address.port}/v1`,
				models: [{ id: "fixture", contextWindow: 128000, maxTokens: 4096 }],
			},
		});
		await client.eval(
			`window.mermaidPreviewTrust=${api}.ensureProjectTrust({cwd:${JSON.stringify(cwd)}});true`,
		);
		const trust = await wait(
			`${api}.getPendingInteractions().then(p=>p.trust.find(r=>r.cwd===${JSON.stringify(cwd)}))`,
			"private empty project trust",
		);
		const answer = trust.options.findIndex((option) => option.key === "trust");
		assert(answer >= 0);
		await call("respondTrust", { requestId: trust.id, answer });
		assert(await client.eval("window.mermaidPreviewTrust"));

		const session = await call("createSession", {
			options: { cwd, provider: "mermaid-preview", modelId: "fixture", thinkingLevel: "off" },
		});
		const sessionFolder = dirname(session.sessionFile);
		assert.equal(dirname(sessionFolder), sessions);
		// The SDK chooses the path before creating its directory on first save.
		await mkdir(sessionFolder, { mode: 0o700 });
		assert.equal(await realpath(sessionFolder), sessionFolder);
		await call("setSessionName", { sessionId: session.sessionId, name });
		await call("prompt", { sessionId: session.sessionId, text: prompt });
		await wait(
			`${api}.getSessionBaseline(${JSON.stringify({ sessionId: session.sessionId })}).then(b=>!b.transcript.agentActive&&JSON.stringify(b).includes(${JSON.stringify(authoredHeading)}))`,
			"completed mock turn",
		);
		assert.equal(requests, 1);
		assert.equal(await realpath(session.sessionFile), session.sessionFile);

		await client.send("Page.bringToFront");
		await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		await client.send("Emulation.setDeviceMetricsOverride", {
			width: 1280,
			height: 840,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await click("document.querySelector('[data-session-search-toggle]')");
		await wait("!!document.querySelector('input[role=combobox]')", "session search");
		await client.eval("document.querySelector('input[role=combobox]').focus()");
		await client.send("Input.insertText", { text: name });
		const result = `[...document.querySelectorAll('[role=option]')].find(e=>e.textContent.includes(${JSON.stringify(name)}))`;
		await wait(`!!(${result})`, "fixture result");
		await click(`(${result})`);
		await wait(
			`document.querySelector('[data-session-page]')?.dataset.sessionId===${JSON.stringify(session.sessionId)}&&!document.documentElement.hasAttribute('data-session-slide')`,
			"opened mock session",
		);
		const cards = "document.querySelectorAll('.md-mermaid')";
		await wait(`${cards}.length===2`, "both Mermaid cards");
		const measure = (expression) => `(${diagram})(${expression})`;
		const modalSvg = "document.querySelector('.mermaid-modal-content svg.flowchart')";
		const inlineSvg = (index) => `${cards}[${index}]?.querySelector('svg.flowchart')`;
		const openModal = (index) =>
			click(`[...${cards}[${index}].querySelectorAll('.mermaid-block-header .mermaid-action-btn')].at(-1)`);
		async function closeModal() {
			await click("document.querySelector('.mermaid-modal-close')");
			await wait("!document.querySelector('.mermaid-modal-content')", "closed dialog");
		}
		async function setTheme(theme) {
			await client.send("Emulation.setEmulatedMedia", {
				features: [
					{ name: "prefers-color-scheme", value: theme },
					{ name: "prefers-reduced-motion", value: "reduce" },
				],
			});
			await wait(`document.documentElement.dataset.theme==='${theme}'`, `${theme} UI theme`);
		}
		const colors = [];
		await client.eval(`${cards}[0].scrollIntoView({block:'center'})`);
		for (const theme of ["light", "dark"]) {
			await setTheme(theme);
			const inline = await wait(
				`(()=>{const view=${measure(inlineSvg(0))};return view?.labelContrast>=4.5&&view})()`,
				`readable ${theme} SVG labels`,
			);
			await openModal(0);
			const modal = await wait(measure(modalSvg), "fullscreen diagram");
			context.diagnostic(`${theme} preview: ${JSON.stringify({ inline, modal })}`);
			assert(modal.width > inline.width, "a wide diagram should take advantage of the larger preview");
			assert(
				Math.abs(modal.modalCenter - modal.windowCenter) <= 1,
				"the preview should be vertically centered",
			);
			assert(
				modal.height > 60 && modal.visibleHeight >= modal.height - 1,
				"the dialog must fit the whole SVG when there is room",
			);
			assert.deepEqual(inline.inlineSurface, {
				background: "rgba(0, 0, 0, 0)",
				shadow: "none",
				fullWidth: true,
				padding: "0px",
			});
			for (const view of [inline, modal]) {
				assert.deepEqual(
					view.corners,
					Array.from({ length: 3 }, () => ["8px", "8px"]),
				);
				assert.deepEqual(view.authoredCorners, view.expectedAuthoredCorners);
				assert.deepEqual(view.defaultNode, view.themeNode);
				assert.deepEqual(view.cluster, view.themeCluster);
				assert(view.labelContrast >= 4.5, "default labels should remain readable on the new fill");
				assert.deepEqual(view.classNode, { fill: "rgb(209, 250, 229)", stroke: "rgb(4, 120, 87)" });
				assert.deepEqual(view.styledNode, { fill: "rgb(255, 237, 213)", stroke: "rgb(194, 65, 12)" });
			}
			colors.push(modal.defaultNode.fill);
			await closeModal();
		}
		assert.notEqual(colors[0], colors[1], "default nodes should follow the light/dark app tokens");

		await context.test(
			"an explicit dark Mermaid theme keeps its paint and contrast in a light app",
			async () => {
				await setTheme("light");
				await client.eval(`${cards}[1].scrollIntoView({block:'center'})`);
				const inline = await wait(measure(inlineSvg(1)), "authored inline diagram");
				await openModal(1);
				const modal = await wait(measure(modalSvg), "authored fullscreen diagram");
				for (const view of [inline, modal]) {
					// Mermaid's built-in dark theme uses #1f2020 for the node and #ccc for its border.
					assert.deepEqual(view.defaultNode, { fill: "rgb(31, 32, 32)", stroke: "rgb(204, 204, 204)" });
					assert(view.labelContrast >= 4.5, "authored labels should remain readable on the dark fill");
				}
				assert.equal(modal.label, inline.label, "fullscreen should preserve the authored label paint");
				assert.equal(modal.labelContrast, inline.labelContrast);
				await closeModal();
			},
		);
	} finally {
		try {
			try {
				await client?.closeAndWait();
			} finally {
				if (instance) assert.equal((await stop(instance.handle)).cleanup.completed, true);
			}
		} finally {
			if (mock.listening) {
				mock.closeAllConnections();
				await new Promise((resolve) => mock.close(resolve));
			}
		}
	}
});
