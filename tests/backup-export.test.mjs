import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The database backup against a real SQLite database with the repository's
 * migrations. The D1 stand-in refuses any answer over a byte limit, as D1 does
 * at 50 MB, and the bucket stand-in holds parts to R2's rule: all one size but
 * the last.
 */
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-backup-export-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { openFileBucket } from "./server/runtime/file-bucket.ts";
			export { writeDatabaseRecords, restoreDatabaseRecords } from "./src/lib/backups/export.ts";
			export { runDatabaseBackup } from "./src/lib/backups/runner.ts";
			export { createBackupRecord, failStaleBackups, listBackups } from "./src/lib/backups/service.ts";
			export * from "./src/lib/backups/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "backup-export-test-entry.js",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3"],
	logLevel: "silent",
});

const m = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

async function newDatabase(name) {
	const database = new m.SqliteDatabase(join(outDir, `${name}.sqlite`));
	await m.applyMigrations(database, join(root, "drizzle", "migrations"));
	return database;
}

/** Audit log rows need no other table: `count` of them, each carrying `noteBytes` of text. */
function addRows(database, count, noteBytes) {
	const insert = database.db.prepare("INSERT INTO audit_logs (id, action, metadata, created_at) VALUES (?, 'test', ?, ?)");
	database.db.transaction(() => {
		for (let index = 0; index < count; index++) insert.run(`log_${index}`, `${index}-${"x".repeat(noteBytes)}`, index);
	})();
}

/** D1 as the backup sees it, refusing any answer whose rows weigh more than `limitBytes`. */
function limited(database, limitBytes) {
	const stats = { queries: 0, refused: 0, largest: 0 };
	const wrap = (statement) => ({
		bind: (...values) => wrap(statement.bind(...values)),
		run: () => statement.run(),
		all: async () => {
			stats.queries++;
			const result = await statement.all();
			const bytes = Buffer.byteLength(JSON.stringify(result.results));
			if (bytes > limitBytes) {
				stats.refused++;
				throw new Error("D1_ERROR: D1 query result exceeded the maximum response size limit of 50 MB");
			}
			stats.largest = Math.max(stats.largest, bytes);
			return result;
		},
	});
	return { db: { prepare: (sql) => wrap(database.prepare(sql)), batch: (statements) => database.batch(statements) }, stats };
}

async function exported(db) {
	const chunks = [];
	await m.writeDatabaseRecords(db, async (chunk) => { chunks.push(Buffer.from(chunk)); });
	return Buffer.concat(chunks);
}

const allRows = (database, table) => database.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

test("a table larger than one answer can hold is exported whole, in pages", async () => {
	const database = await newDatabase("paged");
	addRows(database, 500, 2000);
	const whole = Buffer.byteLength(JSON.stringify(allRows(database, "audit_logs")));
	const { db, stats } = limited(database, 100_000);
	assert.ok(whole > 100_000 * 5, "the table is several answers large");

	const document = JSON.parse((await exported(db)).toString("utf8"));
	assert.equal(document.format, "mailflare-database-backup");
	assert.equal(document.version, 1);
	assert.deepEqual(document.tables.audit_logs, allRows(database, "audit_logs"));
	assert.deepEqual(document.tables.sessions, []);
	assert.ok(!("__backup_rowid" in document.tables.audit_logs[0]));
	assert.ok(stats.largest <= 100_000);
});

test("a refused answer is asked for again in smaller pages, down to one row", async () => {
	const database = await newDatabase("refused");
	addRows(database, 40, 3000);
	// Twenty rows, the first page, weigh about 60 kB: over the limit, so it must halve.
	const { db, stats } = limited(database, 8000);
	const document = JSON.parse((await exported(db)).toString("utf8"));
	assert.deepEqual(document.tables.audit_logs, allRows(database, "audit_logs"));
	assert.ok(stats.refused > 0);

	// A single row over the limit cannot be paged around: the error is the caller's.
	await assert.rejects(exported(limited(database, 1000).db), /maximum response size/);
});

test("row counts on and around a page boundary all come through", async () => {
	for (const count of [0, 1, 19, 20, 21, 40, 41]) {
		const database = await newDatabase(`edge-${count}`);
		addRows(database, count, 10);
		const document = JSON.parse((await exported(database)).toString("utf8"));
		assert.deepEqual(document.tables.audit_logs, allRows(database, "audit_logs"), `${count} rows`);
	}
});

test("small rows need few queries", async () => {
	const database = await newDatabase("small");
	addRows(database, 30_000, 1);
	const { db, stats } = limited(database, 50_000_000);
	const document = JSON.parse((await exported(db)).toString("utf8"));
	assert.equal(document.tables.audit_logs.length, 30_000);
	assert.ok(stats.queries < 80, `${stats.queries} queries`);
});

test("the exported document restores into an empty database", async () => {
	const source = await newDatabase("source");
	addRows(source, 120, 500);
	const bytes = await exported(limited(source, 20_000).db);
	const target = await newDatabase("target");
	await m.restoreDatabaseRecords(target, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	assert.deepEqual(allRows(target, "audit_logs"), allRows(source, "audit_logs"));
});

test("nextPageRows aims at the byte target and never more than quadruples", () => {
	assert.equal(m.nextPageRows(20, 1000, 4000), 80);
	assert.equal(m.nextPageRows(20, 10, 4000), 80);
	assert.equal(m.nextPageRows(20, 40_000, 4000), 2);
	assert.equal(m.nextPageRows(20, 4_000_000, 4000), 1);
	assert.equal(m.nextPageRows(10_000, 10, 4000), m.BACKUP_PAGE_MAX_ROWS);
});

test("the splitter hands over equal parts and then the remainder", async () => {
	const parts = [];
	const splitter = m.createPartSplitter(10, async (part) => { parts.push(Buffer.from(part).toString()); });
	await splitter.push(Buffer.from("abc"));
	await splitter.push(Buffer.from("defghijklmnopqrstuvwxyz"));
	await splitter.push(Buffer.from("0123"));
	assert.equal(await splitter.finish(), 30);
	assert.deepEqual(parts, ["abcdefghij", "klmnopqrst", "uvwxyz0123"]);

	const exact = [];
	const even = m.createPartSplitter(4, async (part) => { exact.push(part.byteLength); });
	await even.push(Buffer.from("abcdefgh"));
	assert.equal(await even.finish(), 8);
	assert.deepEqual(exact, [4, 4]);
});

/** An R2 bucket that keeps parts in memory and holds them to R2's size rule. */
function strictBucket() {
	const objects = new Map();
	const state = { aborted: 0, partSizes: [] };
	return {
		state,
		objects,
		delete: async (key) => { objects.delete(key); },
		createMultipartUpload: async (key) => {
			const parts = [];
			return {
				uploadPart: async (partNumber, value) => {
					assert.equal(partNumber, parts.length + 1);
					parts.push(Buffer.from(value));
					state.partSizes.push(value.byteLength);
					return { partNumber, etag: String(partNumber) };
				},
				abort: async () => { state.aborted++; },
				complete: async (uploaded) => {
					assert.equal(uploaded.length, parts.length);
					for (const part of parts.slice(0, -1)) {
						assert.equal(part.byteLength, m.BACKUP_PART_BYTES, "every part but the last is one size");
					}
					objects.set(key, Buffer.concat(parts));
				},
			};
		},
	};
}

test("a backup larger than one part is uploaded in equal parts and recorded with its size", async () => {
	const database = await newDatabase("run");
	addRows(database, 9000, 2000);
	const bucket = strictBucket();
	const env = { DB: database, BUCKET: bucket };
	const id = await m.createBackupRecord(env, "manual");
	await m.runDatabaseBackup(env, id);

	const [row] = await m.listBackups(env);
	assert.equal(row.status, "completed");
	const stored = bucket.objects.get(row.r2Key);
	assert.equal(row.size, stored.byteLength);
	assert.ok(bucket.state.partSizes.length >= 3, `${bucket.state.partSizes.length} parts`);
	assert.equal(JSON.parse(stored.toString("utf8")).tables.audit_logs.length, 9000);
});

test("a backup that fails part-way abandons its upload and is recorded as failed", async () => {
	const database = await newDatabase("fail");
	addRows(database, 40, 3000);
	const bucket = strictBucket();
	const env = { DB: database, BUCKET: bucket };
	const id = await m.createBackupRecord(env, "manual");
	const broken = { ...env, DB: Object.assign(Object.create(database), { prepare: (sql) => {
		if (sql.includes("FROM messages ")) throw new Error("boom");
		return database.prepare(sql);
	} }) };
	await assert.rejects(m.runDatabaseBackup(broken, id), /boom/);
	const [row] = await m.listBackups(env);
	assert.equal(row.status, "failed");
	assert.equal(row.error, "boom");
	assert.equal(bucket.state.aborted, 1);
	assert.equal(bucket.objects.size, 0);
});

test("the file bucket assembles a multipart upload into one object", async () => {
	const dir = join(outDir, "bucket");
	const bucket = m.openFileBucket(dir);
	const upload = await bucket.createMultipartUpload("backups/a.json", { httpMetadata: { contentType: "application/json" } });
	const parts = [await upload.uploadPart(1, Buffer.from('{"a":')), await upload.uploadPart(2, Buffer.from("1}"))];
	assert.equal(await bucket.head("backups/a.json"), null);
	const object = await upload.complete(parts);
	assert.equal(object.size, 7);
	assert.equal(readFileSync(join(dir, "backups/a.json"), "utf8"), '{"a":1}');
	assert.equal((await bucket.get("backups/a.json")).httpMetadata.contentType, "application/json");

	const abandoned = await bucket.createMultipartUpload("backups/b.json");
	await abandoned.uploadPart(1, Buffer.from("x"));
	await abandoned.abort();
	assert.equal(await bucket.head("backups/b.json"), null);
});

test("a run that never recorded a result is marked failed after an hour, and no sooner", async () => {
	const database = await newDatabase("stale");
	const env = { DB: database };
	const now = new Date("2026-11-30T12:00:00Z");
	const at = (minutesAgo) => Math.floor((now.getTime() - minutesAgo * 60_000) / 1000);
	const insert = database.db.prepare("INSERT INTO backups (id, status, trigger, created_at, started_at) VALUES (?, ?, 'scheduled', ?, ?)");
	insert.run("old_running", "running", at(600), at(600));
	insert.run("old_queued", "queued", at(90), null);
	insert.run("fresh_running", "running", at(600), at(10));
	insert.run("done", "completed", at(600), at(600));

	await m.failStaleBackups(env, now);
	const status = Object.fromEntries(database.db.prepare("SELECT id, status FROM backups").all().map((row) => [row.id, row.status]));
	assert.deepEqual(status, { old_running: "failed", old_queued: "failed", fresh_running: "running", done: "completed" });
	const row = database.db.prepare("SELECT error, completed_at FROM backups WHERE id = 'old_running'").get();
	assert.equal(row.error, "The backup was stopped before it finished");
	assert.equal(row.completed_at, Math.floor(now.getTime() / 1000));
});
