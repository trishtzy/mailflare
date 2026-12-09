import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

/**
 * `setReject` answers the sending server with a permanent failure: the sender gets a bounce and the mail is
 * never stored. Only a routing rule may do that. A database, bucket or queue that is briefly out of reach
 * must make the handler throw instead, which Cloudflare answers with a temporary failure the sender retries.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-worker-email-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: { contents: 'export { handleWorkerEmail } from "./src/lib/email/worker-email.ts";', resolveDir: root, loader: "ts" },
	outfile: join(outDir, "worker-email.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	packages: "external",
	alias: { "@": join(root, "src") },
});
const { handleWorkerEmail } = await import(pathToFileURL(join(outDir, "worker-email.mjs")).href);

function message(headers = {}) {
	const state = { rejected: null, forwarded: [] };
	return {
		state,
		from: "sender@other.test",
		to: "owner@example.test",
		headers: new Headers(headers),
		raw: new Response("Subject: hi\r\n\r\nbody").body,
		setReject(reason) { state.rejected = reason; },
		async forward(destination) { state.forwarded.push(destination); },
	};
}

function environment({ queueFails = false } = {}) {
	const sent = [];
	return { sent, INBOUND_QUEUE: { async send(payload) { if (queueFails) throw new Error("queue unavailable"); sent.push(payload); } } };
}

const steps = (overrides = {}) => ({
	resolveIncomingMail: async () => null,
	getAccountForwardingDestination: async () => null,
	storeRawToR2: async () => "inbound/1-abc.eml",
	...overrides,
});

const quiet = async (run) => {
	const original = console.error;
	console.error = () => {};
	try { return await run(); } finally { console.error = original; }
};

test("mail is stored and queued", async () => {
	const mail = message({ subject: "hi" });
	const env = environment();
	await handleWorkerEmail(mail, env, steps());
	assert.equal(mail.state.rejected, null);
	assert.deepEqual(env.sent, [{ from: "sender@other.test", to: "owner@example.test", rawR2Key: "inbound/1-abc.eml", headers: { subject: "hi" } }]);
});

test("a database that cannot answer makes the sender retry instead of bouncing the mail", async () => {
	const mail = message();
	const env = environment();
	const failure = new Error("D1_ERROR: database is unavailable");
	await quiet(() => assert.rejects(handleWorkerEmail(mail, env, steps({ resolveIncomingMail: async () => { throw failure; } })), failure));
	assert.equal(mail.state.rejected, null, "setReject is a permanent bounce");
	assert.deepEqual(env.sent, []);
});

test("a bucket or queue that fails makes the sender retry too", async () => {
	const stored = message();
	await quiet(() => assert.rejects(handleWorkerEmail(stored, environment(), steps({ storeRawToR2: async () => { throw new Error("R2 unavailable"); } })), /R2 unavailable/));
	assert.equal(stored.state.rejected, null);

	const queued = message();
	await quiet(() => assert.rejects(handleWorkerEmail(queued, environment({ queueFails: true }), steps()), /queue unavailable/));
	assert.equal(queued.state.rejected, null);
});

test("a routing rule still rejects for good", async () => {
	const mail = message();
	const env = environment();
	await handleWorkerEmail(mail, env, steps({ resolveIncomingMail: async () => ({ action: "reject", rejectReason: "Mailbox unavailable" }) }));
	assert.equal(mail.state.rejected, "Mailbox unavailable");
	assert.deepEqual(env.sent, []);
});

test("a forward rule that keeps no copy stores nothing", async () => {
	const mail = message();
	const env = environment();
	await handleWorkerEmail(mail, env, steps({ resolveIncomingMail: async () => ({ action: "forward", forwardTo: "elsewhere@other.test", keepCopy: false }) }));
	assert.deepEqual(mail.state.forwarded, ["elsewhere@other.test"]);
	assert.deepEqual(env.sent, []);
});
