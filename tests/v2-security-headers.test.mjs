import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
// The parser Next compiles a header rule's `source` with.
const { pathToRegexp } = require("next/dist/compiled/path-to-regexp");

const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-v2-headers-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { GLOBAL_HEADERS_SOURCE, getSecurityHeaders } from "./src/lib/security/headers.ts";
			export { applyV2SecurityHeaders, V2_CSP, V2_META_CSP } from "./src/lib/v2/security-utils.ts";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "headers.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(outDir, "headers.mjs")).href);

/**
 * A site-wide header rule that matches a /v2 path replaces the v2 handler's own
 * policy with the looser one (script-src 'unsafe-inline', no same-origin frames),
 * which left the composer unprotected and the PDF viewer blank.
 */
test("the site-wide header rule leaves /v2 to its handler and nothing else", () => {
	const rule = pathToRegexp(lib.GLOBAL_HEADERS_SOURCE);
	for (const path of ["/v2", "/v2/", "/v2/inbox", "/v2/inbox/msg_1", "/v2/body/msg_1", "/v2/push/check"]) {
		assert.equal(rule.test(path), false, `${path} is left out`);
	}
	for (const path of ["/", "/inbox", "/login", "/v2-assets/app.js", "/v2x", "/v20/inbox", "/api/messages/m/attachments/a", "/settings/v2", "/sw.js"]) {
		assert.equal(rule.test(path), true, `${path} is covered`);
	}
});

test("a /v2 response carries every site-wide header, with v2's own policy", () => {
	const headers = lib.applyV2SecurityHeaders(new Headers({ "Content-Security-Policy": "default-src *", "X-Other": "kept" }));
	for (const { key } of lib.getSecurityHeaders()) assert.ok(headers.has(key), `${key} is set`);
	assert.equal(headers.get("Content-Security-Policy"), lib.V2_CSP);
	assert.equal(headers.get("X-Frame-Options"), "DENY");
	assert.equal(headers.get("Referrer-Policy"), "same-origin");
	assert.equal(headers.get("X-Other"), "kept");
});

test("the v2 policy allows scripts and frames from this origin only", () => {
	const directives = Object.fromEntries(lib.V2_CSP.split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1).join(" ")]));
	assert.equal(directives["script-src"], "'self'");
	assert.equal(directives["frame-src"], "'self'");
	assert.equal(directives["object-src"], "'none'");
	assert.equal(directives["frame-ancestors"], "'none'");
	// A <meta> policy cannot carry frame-ancestors; everything else must match the header.
	assert.equal(lib.V2_META_CSP, lib.V2_CSP.replace("; frame-ancestors 'none'", ""));
});

test("a /v2 request that throws is still answered with the v2 headers", async () => {
	await build({
		entryPoints: [join(root, "src/lib/v2/handler.ts")],
		outfile: join(outDir, "handler.mjs"),
		bundle: true,
		// Some dependencies are CommonJS and expect these.
		banner: { js: 'import { createRequire as __cr } from "node:module"; import { fileURLToPath as __fu } from "node:url"; import { dirname as __dn } from "node:path"; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);' },
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		logLevel: "silent",
	});
	const { handleV2Request } = await import(pathToFileURL(join(outDir, "handler.mjs")).href);
	// Every binding fails, as when D1 is unreachable.
	const env = new Proxy({}, { get() { throw new Error("binding unavailable"); } });
	const error = console.error;
	console.error = () => {};
	let response;
	try {
		response = await handleV2Request(new Request("https://mail.test/v2/inbox", { headers: { Cookie: "ep_session=abc" } }), env);
	} finally {
		console.error = error;
	}
	assert.equal(response.status, 500);
	assert.equal(response.headers.get("Content-Security-Policy"), lib.V2_CSP);
	assert.equal(response.headers.get("X-Frame-Options"), "DENY");
	assert.equal(response.headers.get("Cache-Control"), "no-store");
});
