import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { build } from "esbuild";

import { splitSql } from "../scripts/migration-bundle-utils.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Backups failed in production once `messages` no longer fitted one query: D1 answers a query with at most
 * 50 MB and resets its isolate over memory before that. A local database has neither limit, so the D1 facade
 * here refuses any result over a cap, which is what keeps a whole-table read from coming back unnoticed.
 */
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-backup-paged-export-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: { contents: 'export * from "./src/lib/backups/export.ts";', resolveDir: root, loader: "ts" },
	outfile: join(outDir, "backup.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { exportDatabaseRecords, writeDatabaseBackup, restoreDatabaseRecords } = await import(pathToFileURL(join(outDir, "backup.mjs")).href);

const migrationsDir = join(root, "drizzle/migrations");
const migrationFiles = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();

function migrated() {
	const sqlite = new Database(":memory:");
	for (const file of migrationFiles) for (const statement of splitSql(readFileSync(join(migrationsDir, file), "utf8"))) sqlite.exec(statement);
	return sqlite;
}

/** A D1Database over better-sqlite3 that refuses a result larger than `maxResultBytes`, as D1 does at 50 MB. */
function d1(sqlite, { maxResultBytes = Infinity, log = [], refuse } = {}) {
	const prepare = (sql) => {
		if (refuse?.(sql)) throw new Error("not authorized: SQLITE_AUTH");
		const statement = {
			values: [],
			bind(...values) { statement.values = values; return statement; },
			async all() {
				const results = sqlite.prepare(sql).all(...statement.values);
				const bytes = Buffer.byteLength(JSON.stringify(results));
				log.push({ sql, bytes });
				if (bytes > maxResultBytes) throw new Error("D1_ERROR: D1 query result exceeded the maximum response size limit");
				return { results, success: true, meta: {} };
			},
			async first() { return sqlite.prepare(sql).get(...statement.values) ?? null; },
			async run() { sqlite.prepare(sql).run(...statement.values); return { results: [], success: true, meta: {} }; },
		};
		return statement;
	};
	return { prepare, async batch(statements) { return Promise.all(statements.map((statement) => statement.run())); } };
}

function seed(sqlite, bodies) {
	sqlite.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'u1@example.test', 'U', 'x', 1)").run();
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, direction, from_addr, to_addr, subject, html_body, created_at) VALUES (?, 'u1', 'inbound', 'a@example.test', 'b@example.test', 's', ?, 1)");
	bodies.forEach((body, index) => insert.run(`m${index}`, body));
}

function bucket({ failOnPart } = {}) {
	const state = { puts: 0, parts: [], aborted: false, body: null };
	return {
		state,
		async put(_key, body) {
			state.puts += 1;
			state.body = Buffer.from(body);
			return { size: state.body.length };
		},
		async createMultipartUpload() {
			return {
				async uploadPart(partNumber, body) {
					if (failOnPart === partNumber) throw new Error("part failed");
					state.parts.push(Buffer.from(body));
					return { partNumber, etag: `e${partNumber}` };
				},
				async abort() { state.aborted = true; },
				async complete(parts) {
					assert.deepEqual(parts.map((part) => part.partNumber), parts.map((_, index) => index + 1));
					state.body = Buffer.concat(state.parts);
					return { size: state.body.length };
				},
			};
		},
	};
}

/** What the export did before it was paged: every table whole. */
function wholeTables(sqlite, document) {
	return Object.fromEntries(Object.keys(document.tables).map((table) => [table, sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

const KB = 1024;

test("no query returns more than a page, and the document equals a whole-table export", async () => {
	const sqlite = migrated();
	// 120 messages of 40 KB (4.8 MB) and one of 600 KB, far more than the 256 KB page.
	seed(sqlite, [...Array.from({ length: 120 }, (_, index) => `${index}`.padEnd(40 * KB, "x")), "big".padEnd(600 * KB, "y")]);
	const log = [];
	// Largest allowed result: the one oversize row, with room for its other columns.
	const db = d1(sqlite, { maxResultBytes: 700 * KB, log });
	const store = bucket();
	const size = await writeDatabaseBackup(db, store, "backups/database/b1/file.json", { pageBytes: 256 * KB, partSize: 1024 * KB });

	assert.equal(size, store.state.body.length);
	assert.equal(store.state.puts, 0, "a document over one part is a multipart upload");
	assert.ok(store.state.parts.length >= 5, `parts: ${store.state.parts.length}`);
	for (const part of store.state.parts.slice(0, -1)) assert.equal(part.length, 1024 * KB, "every part but the last has the same size");

	const document = JSON.parse(store.state.body.toString("utf8"));
	assert.equal(document.format, "mailflare-database-backup");
	assert.equal(document.version, 1);
	assert.deepEqual(document.tables, wholeTables(sqlite, document));
	assert.equal(document.tables.messages.length, 121);
	assert.deepEqual(document.tables.contacts, [], "an empty table is an empty list");

	// Pages other than the oversize row's stay near the page size.
	const messagePages = log.filter((entry) => entry.sql.includes("FROM messages WHERE rowid > ? AND rowid <= ?"));
	assert.ok(messagePages.length >= 20, `message pages: ${messagePages.length}`);
	assert.equal(messagePages.filter((entry) => entry.bytes > 300 * KB).length, 1, "only the oversize row is read on its own");
});

test("a small database is one plain put", async () => {
	const sqlite = migrated();
	seed(sqlite, ["hello"]);
	const store = bucket();
	const size = await writeDatabaseBackup(d1(sqlite), store, "k");
	assert.equal(store.state.puts, 1);
	assert.equal(store.state.parts.length, 0);
	assert.equal(size, store.state.body.length);
	assert.deepEqual(JSON.parse(store.state.body.toString("utf8")).tables.messages.map((row) => row.id), ["m0"]);
});

test("a failed part aborts the upload and fails the backup", async () => {
	const sqlite = migrated();
	seed(sqlite, Array.from({ length: 60 }, () => "z".repeat(40 * KB)));
	const store = bucket({ failOnPart: 2 });
	await assert.rejects(writeDatabaseBackup(d1(sqlite), store, "k", { partSize: 1024 * KB }), /part failed/);
	assert.equal(store.state.aborted, true);
});

test("the paged document restores through the unchanged restore", async () => {
	const source = migrated();
	seed(source, [...Array.from({ length: 30 }, (_, index) => `${index}`.padEnd(40 * KB, "x")), "big".padEnd(600 * KB, "y")]);
	const content = await exportDatabaseRecords(d1(source, { maxResultBytes: 700 * KB }), { pageBytes: 256 * KB });

	const target = migrated();
	await restoreDatabaseRecords(d1(target), content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength));
	const rows = (sqlite) => sqlite.prepare("SELECT * FROM messages ORDER BY id").all();
	assert.deepEqual(rows(target), rows(source));
	assert.deepEqual(target.prepare("SELECT id FROM users").all(), [{ id: "u1" }]);
});

test("a database with a table the backup does not list still aborts", async () => {
	const sqlite = migrated();
	sqlite.exec("CREATE TABLE future_table (id TEXT PRIMARY KEY)");
	await assert.rejects(writeDatabaseBackup(d1(sqlite), bucket(), "k"), /future_table not listed in BACKUP_TABLES/);
});

test("the schema read names its tables, and pages stay small when D1 refuses it", async () => {
	const sqlite = migrated();
	seed(sqlite, Array.from({ length: 60 }, (_, index) => `${index}`.padEnd(40 * KB, "x")));
	const expected = sqlite.prepare("SELECT * FROM messages ORDER BY rowid").all();

	// D1 refuses pragma_table_info over its own _cf_KV table, so the join must never range over every table.
	sqlite.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)");
	const log = [];
	await exportDatabaseRecords(d1(sqlite, { maxResultBytes: 400 * KB, log }), { pageBytes: 256 * KB });
	const schemaRead = log.find((entry) => entry.sql.includes("pragma_table_info(m.name)"));
	assert.match(schemaRead.sql, /m\.name IN \('users', /);

	// With the join refused outright, the per-table PRAGMA finds the same columns.
	const fallbackLog = [];
	const db = d1(sqlite, { maxResultBytes: 400 * KB, log: fallbackLog, refuse: (sql) => sql.includes("pragma_table_info(") });
	const document = JSON.parse(new TextDecoder().decode(await exportDatabaseRecords(db, { pageBytes: 256 * KB })));
	assert.deepEqual(document.tables.messages, expected);
	assert.ok(fallbackLog.some((entry) => entry.sql === "PRAGMA table_info(messages)"));
});

test("a bucket without multipart uploads gets the whole document in one put", async () => {
	const sqlite = migrated();
	seed(sqlite, Array.from({ length: 60 }, () => "z".repeat(40 * KB)));
	const store = bucket();
	delete store.createMultipartUpload;
	const size = await writeDatabaseBackup(d1(sqlite), store, "k", { partSize: 1024 * KB });
	assert.equal(store.state.puts, 1);
	assert.ok(size > 2 * 1024 * KB);
	assert.equal(JSON.parse(store.state.body.toString("utf8")).tables.messages.length, 60);
});
