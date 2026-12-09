import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

/**
 * An inbound job that keeps failing used to be retried three times, ten seconds apart, and then given up
 * without a trace. It now backs off over hours, and when it runs out of retries the raw mail is copied
 * to `dead/` with the reason, so undelivered mail can be found.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-inbound-dead-letter-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: { utils: join(root, "worker-utils.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	packages: "external",
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});
const { settleInboundFailure, inboundRetryDelaySeconds, isFinalInboundAttempt, INBOUND_MAX_RETRIES } = await import(pathToFileURL(join(outDir, "utils.mjs")).href);

const body = { from: "sender@other.test", to: "owner@example.test", rawR2Key: "inbound/1700000000000-abc.eml", headers: {} };

function message(attempts) {
	const calls = [];
	return { calls, attempts, body, ack: () => calls.push(["ack"]), retry: (options) => calls.push(["retry", options]) };
}

function bucket({ raw = "Subject: hi\r\n\r\nbody", putFails = false } = {}) {
	const objects = new Map(raw === null ? [] : [[body.rawR2Key, { bytes: new TextEncoder().encode(raw) }]]);
	return {
		objects,
		async get(key) {
			const object = objects.get(key);
			return object ? { arrayBuffer: async () => object.bytes.buffer } : null;
		},
		async put(key, bytes, options) {
			if (putFails) throw new Error("R2 unavailable");
			objects.set(key, { bytes: new Uint8Array(bytes), options });
		},
	};
}

const quiet = async (run) => {
	const original = console.error;
	console.error = () => {};
	try { return await run(); } finally { console.error = original; }
};

test("the retry limit in code is the one in the queue configuration", () => {
	for (const file of ["wrangler.jsonc", "wrangler.jsonc.example"]) {
		const config = readFileSync(join(root, file), "utf8");
		const consumer = /"queue": "mailflare-inbound",[\s\S]*?\}/.exec(config.slice(config.indexOf('"consumers"')))[0];
		assert.equal(Number(/"max_retries": (\d+)/.exec(consumer)[1]), INBOUND_MAX_RETRIES, file);
		assert.match(consumer, /"dead_letter_queue": "mailflare-inbound-dlq"/, file);
	}
});

test("retries back off from 10 seconds to an hour, about four hours in all", () => {
	assert.equal(inboundRetryDelaySeconds(1), 10);
	assert.equal(inboundRetryDelaySeconds(2), 20);
	assert.equal(inboundRetryDelaySeconds(INBOUND_MAX_RETRIES), 3600);
	let total = 0;
	for (let attempt = 1; attempt <= INBOUND_MAX_RETRIES; attempt += 1) total += inboundRetryDelaySeconds(attempt);
	assert.ok(total > 3 * 3600 && total < 6 * 3600, `${total} s`);
	// The queue accepts a retry delay of at most 12 hours.
	assert.ok(inboundRetryDelaySeconds(50) <= 12 * 3600);
});

test("a failed attempt that is not the last is retried, with nothing copied", async () => {
	const store = bucket();
	const first = message(1);
	await settleInboundFailure(first, { BUCKET: store }, new Error("D1 unavailable"));
	assert.deepEqual(first.calls, [["retry", { delaySeconds: 10 }]]);
	const last = message(INBOUND_MAX_RETRIES);
	assert.equal(isFinalInboundAttempt(INBOUND_MAX_RETRIES), false);
	await settleInboundFailure(last, { BUCKET: store }, new Error("D1 unavailable"));
	assert.deepEqual(last.calls, [["retry", { delaySeconds: 3600 }]]);
	assert.deepEqual([...store.objects.keys()], [body.rawR2Key]);
});

test("the final failed attempt copies the raw mail to dead/ with the reason, keeps the original, and acks", async () => {
	const store = bucket();
	const msg = message(INBOUND_MAX_RETRIES + 1);
	assert.equal(isFinalInboundAttempt(msg.attempts), true);
	await quiet(() => settleInboundFailure(msg, { BUCKET: store }, new Error("no such column: messages.new_col")));
	assert.deepEqual(msg.calls, [["ack"]]);
	assert.deepEqual([...store.objects.keys()].sort(), ["dead/1700000000000-abc.eml", body.rawR2Key]);
	const dead = store.objects.get("dead/1700000000000-abc.eml");
	assert.equal(new TextDecoder().decode(dead.bytes), "Subject: hi\r\n\r\nbody");
	assert.equal(dead.options.customMetadata.from, "sender@other.test");
	assert.equal(dead.options.customMetadata.to, "owner@example.test");
	assert.equal(dead.options.customMetadata.error, "no such column: messages.new_col");
	assert.match(dead.options.customMetadata.failedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("when the copy cannot be made the job is left to the dead-letter queue, never acked", async () => {
	const failing = message(INBOUND_MAX_RETRIES + 1);
	await quiet(() => settleInboundFailure(failing, { BUCKET: bucket({ putFails: true }) }, new Error("boom")));
	assert.deepEqual(failing.calls.map(([kind]) => kind), ["retry"]);

	const missing = message(INBOUND_MAX_RETRIES + 1);
	await quiet(() => settleInboundFailure(missing, { BUCKET: bucket({ raw: null }) }, new Error("boom")));
	assert.deepEqual(missing.calls.map(([kind]) => kind), ["retry"]);
});
