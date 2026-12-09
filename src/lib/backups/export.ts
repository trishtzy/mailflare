import type { DatabaseBackupDocument, DatabaseBackupTable, DatabaseRecord } from "./types";
import { mergeLegacyMessageBodies } from "./utils";

const BACKUP_TABLES: DatabaseBackupTable[] = ["users", "domains", "mailboxes", "mailbox_access", "contacts", "folders", "api_keys", "messages", "message_attachments", "outbound_jobs", "routing_rules", "webhooks", "webhook_deliveries", "sessions", "audit_logs", "backup_settings", "backups", "app_settings", "license_settings", "email_templates", "calendar_events", "auto_reply_deliveries", "spam_token_stats", "spam_reputation", "spam_feedback", "mailbox_aliases", "password_reset_tokens", "mfa_recovery_codes", "login_challenges", "push_subscriptions"];
/**
 * Tables every backup document must contain. Tables added to BACKUP_TABLES
 * after the format shipped are absent from older documents, so they stay
 * optional here and are filled in as empty on restore.
 */
const REQUIRED_BACKUP_TABLES: DatabaseBackupTable[] = ["users", "domains", "mailboxes", "mailbox_access", "contacts", "folders", "api_keys", "messages", "message_attachments", "outbound_jobs", "routing_rules", "webhooks", "webhook_deliveries", "sessions", "audit_logs", "backup_settings", "backups", "app_settings", "license_settings"];
const INSERT_BATCH_SIZE = 50;

export function getBackupConfigurationStatus(_env?: CloudflareEnv) {
	return { configured: true, missing: [] };
}

/**
 * Tables D1 manages itself, which are intentionally absent from BACKUP_TABLES.
 */
// Derived tables: rebuilt by triggers when messages are restored.
const INTERNAL_TABLE_PATTERNS = ["sqlite_%", "_cf%", "messages_fts%", "conversation_view%"];
/**
 * The search index is derived data: its triggers repopulate it as messages are
 * restored, so it is neither exported nor part of the coverage check. The JMAP
 * change log is likewise not backed up: a restore invalidates every client's
 * sync state anyway, so it is cleared afterwards and clients resync.
 */
const INTERNAL_TABLES = ["d1_migrations", "jmap_change_log"];

/**
 * Fails the backup when the database contains a table BACKUP_TABLES does not
 * list. Without this, a migration that adds a table silently produces backups
 * that omit it, and the omission only surfaces during a restore.
 */
export async function assertBackupTablesCoverDatabase(db: D1Database): Promise<void> {
	const conditions = [
		...INTERNAL_TABLE_PATTERNS.map((pattern) => `name NOT LIKE '${pattern}'`),
		...INTERNAL_TABLES.map((name) => `name <> '${name}'`),
	].join(" AND ");
	const result = await db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${conditions}`)
		.all<{ name: string }>();
	const covered = new Set<string>(BACKUP_TABLES);
	const unlisted = result.results.map((row) => row.name).filter((name) => !covered.has(name));
	if (unlisted.length === 0) return;
	throw new Error(
		`Backup aborted: ${unlisted.join(", ")} not listed in BACKUP_TABLES, so this backup would omit them. Add them to BACKUP_TABLES in src/lib/backups/export.ts.`,
	);
}

/**
 * D1 answers one query with at most 50 MB and resets its isolate when a result does not fit its memory, so no
 * table is read whole. A table with a text or blob column is read by bytes: a cheap index query sums the length
 * of those columns per row (`EXPORT_INDEX_ROWS` rows at a time), then rowid ranges of about `EXPORT_PAGE_BYTES`
 * are read, a single larger row being a range of its own. Tables without such a column are read
 * `EXPORT_PAGE_ROWS` rows at a time. The column list comes from the live schema, so a column added later is
 * counted without a code change. Every backed-up table must therefore be a rowid table.
 */
const EXPORT_PAGE_ROWS = 500;
const EXPORT_INDEX_ROWS = 2000;
const EXPORT_PAGE_BYTES = 4 * 1024 * 1024;
/** R2 multipart parts must all be the same size (5 MiB minimum) except the last. */
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const TEXT_TYPE = /TEXT|CHAR|CLOB|BLOB|^$/i;

export type BackupPaging = { pageRows?: number; pageBytes?: number; indexRows?: number };

/**
 * Text and blob columns of the backed-up tables, in one query. The tables are named because D1 refuses
 * `pragma_table_info` over its own `_cf_KV` (SQLITE_AUTH); PRAGMA table_info per table if this form is refused too.
 */
async function textColumnsByTable(db: D1Database): Promise<Map<string, string[]>> {
	const columns = new Map<string, string[]>();
	const add = (table: string, column: string, type: string) => {
		if (TEXT_TYPE.test(type)) columns.set(table, [...(columns.get(table) ?? []), column]);
	};
	try {
		const rows = (await db.prepare(`SELECT m.name AS tbl, p.name AS col, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name IN (${BACKUP_TABLES.map((table) => `'${table}'`).join(", ")})`).all<{ tbl: string; col: string; type: string }>()).results;
		for (const row of rows) add(row.tbl, row.col, row.type ?? "");
	} catch {
		columns.clear();
		for (const table of BACKUP_TABLES) {
			for (const row of (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string; type: string }>()).results) add(table, row.name, row.type ?? "");
		}
	}
	return columns;
}

const rowBytesSql = (columns: string[]) => columns.map((column) => `COALESCE(LENGTH(CAST(\`${column.replaceAll("`", "``")}\` AS BLOB)), 0)`).join(" + ");

/**
 * Yields the backup document as JSON text in pieces, one page of rows at a time, so neither a query result nor
 * the Worker ever holds a whole table. The pieces join into the same version 1 document a whole-table export
 * wrote, which `restoreDatabaseRecords` reads unchanged.
 */
async function* backupDocumentPieces(db: D1Database, paging: BackupPaging = {}): AsyncGenerator<string> {
	await assertBackupTablesCoverDatabase(db);
	const pageRows = paging.pageRows ?? EXPORT_PAGE_ROWS;
	const pageBytes = paging.pageBytes ?? EXPORT_PAGE_BYTES;
	const indexRows = paging.indexRows ?? EXPORT_INDEX_ROWS;
	yield `{"format":"mailflare-database-backup","version":1,"createdAt":${JSON.stringify(new Date().toISOString())},"tables":{`;
	const textColumns = await textColumnsByTable(db);
	let firstTable = true;
	for (const table of BACKUP_TABLES) {
		yield `${firstTable ? "" : ","}${JSON.stringify(table)}:[`;
		firstTable = false;
		let firstRow = true;
		const emit = (rows: Array<DatabaseRecord & { __rowid: number }>) => {
			const text = rows.map(({ __rowid, ...row }) => JSON.stringify(row)).join(",");
			const piece = text && !firstRow ? `,${text}` : text;
			if (text) firstRow = false;
			return piece;
		};
		const sizeColumns = textColumns.get(table);
		let after = Number.MIN_SAFE_INTEGER;
		if (sizeColumns?.length) {
			const bytesSql = rowBytesSql(sizeColumns);
			for (;;) {
				const index = (await db.prepare(`SELECT rowid AS r, ${bytesSql} AS bytes FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, indexRows).all<{ r: number; bytes: number }>()).results;
				if (!index.length) break;
				// Cut the index page into rowid ranges of about pageBytes. A row is read with the ones before it only
				// while the range stays under pageBytes, so a larger row is a range of its own.
				let rangeStart = after;
				let rangeBytes = 0;
				for (let position = 0; position < index.length; position += 1) {
					rangeBytes += Number(index[position].bytes);
					const next = index[position + 1];
					if (next && rangeBytes + Number(next.bytes) <= pageBytes) continue;
					const rangeEnd = Number(index[position].r);
					const rows = (await db.prepare(`SELECT rowid AS __rowid, * FROM ${table} WHERE rowid > ? AND rowid <= ? ORDER BY rowid`).bind(rangeStart, rangeEnd).all<DatabaseRecord & { __rowid: number }>()).results;
					const piece = emit(rows);
					if (piece) yield piece;
					rangeStart = rangeEnd;
					rangeBytes = 0;
				}
				after = Number(index[index.length - 1].r);
				if (index.length < indexRows) break;
			}
		} else {
			for (;;) {
				const rows = (await db.prepare(`SELECT rowid AS __rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, pageRows).all<DatabaseRecord & { __rowid: number }>()).results;
				if (!rows.length) break;
				after = Number(rows[rows.length - 1].__rowid);
				const piece = emit(rows);
				if (piece) yield piece;
				if (rows.length < pageRows) break;
			}
		}
		yield "]";
	}
	yield "}}";
}

/** The whole document in memory. Only for databases known to be small (tests); backups go through `writeDatabaseBackup`. */
export async function exportDatabaseRecords(db: D1Database, paging: BackupPaging = {}): Promise<Uint8Array> {
	let text = "";
	for await (const piece of backupDocumentPieces(db, paging)) text += piece;
	return new TextEncoder().encode(text);
}

/**
 * Writes the backup document to `key` without holding it whole: pieces are cut into equal parts of a multipart
 * upload, so memory stays near one part plus one page of rows. A document smaller than one part is a plain put,
 * and so is any document on a bucket without multipart uploads (the self-hosted file bucket, where memory is not
 * the Worker's). Returns the stored size.
 */
export async function writeDatabaseBackup(
	db: D1Database,
	bucket: R2Bucket,
	key: string,
	options: { customMetadata?: Record<string, string>; partSize?: number } & BackupPaging = {},
): Promise<number> {
	const partSize = options.partSize ?? UPLOAD_PART_BYTES;
	const encoder = new TextEncoder();
	const putOptions = { httpMetadata: { contentType: "application/json" }, customMetadata: options.customMetadata };
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;
	let upload: R2MultipartUpload | null = null;
	const parts: R2UploadedPart[] = [];
	const multipart = typeof bucket.createMultipartUpload === "function";
	// Takes exactly `size` bytes off the front of the pending chunks.
	const take = (size: number) => {
		const out = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			const chunk = pending[0];
			const used = Math.min(chunk.length, size - offset);
			out.set(chunk.subarray(0, used), offset);
			offset += used;
			if (used === chunk.length) pending.shift();
			else pending[0] = chunk.subarray(used);
		}
		pendingBytes -= size;
		return out.buffer as ArrayBuffer;
	};
	try {
		for await (const piece of backupDocumentPieces(db, options)) {
			const bytes = encoder.encode(piece);
			pending.push(bytes);
			pendingBytes += bytes.length;
			while (multipart && pendingBytes >= partSize) {
				upload ??= await bucket.createMultipartUpload(key, putOptions);
				parts.push(await upload.uploadPart(parts.length + 1, take(partSize)));
			}
		}
		if (!upload) return (await bucket.put(key, take(pendingBytes), putOptions)).size;
		if (pendingBytes) parts.push(await upload.uploadPart(parts.length + 1, take(pendingBytes)));
		return (await upload.complete(parts)).size;
	} catch (error) {
		await upload?.abort().catch(() => undefined);
		throw error;
	} finally {
		pending = [];
	}
}

export async function restoreDatabaseRecords(db: D1Database, content: ArrayBuffer): Promise<void> {
	const document = parseDatabaseBackup(content);
	mergeLegacyMessageBodies(document);
	fillMissingBackupTables(document);
	validateDatabaseBackup(document);
	for (const table of [...BACKUP_TABLES].reverse()) await db.prepare(`DELETE FROM ${table}`).run();
	for (const table of BACKUP_TABLES) {
		const rows = document.tables[table];
		for (let index = 0; index < rows.length; index += INSERT_BATCH_SIZE) {
			const statements = rows.slice(index, index + INSERT_BATCH_SIZE).map((row) => createInsertStatement(db, table, row));
			if (statements.length > 0) await db.batch(statements);
		}
	}
	// The restore fired the change-log triggers for every deleted and re-inserted
	// row. None of that history is meaningful to a client, so drop it: any client
	// holding an older state gets cannotCalculateChanges and resyncs from scratch.
	await db.prepare("DELETE FROM jmap_change_log").run();
}

function parseDatabaseBackup(content: ArrayBuffer): DatabaseBackupDocument {
	let value: unknown;
	try { value = JSON.parse(new TextDecoder().decode(content)); } catch { throw new Error("The selected file is not a valid Mailflare backup"); }
	if (!isDatabaseBackupDocument(value)) throw new Error("The selected file is not a valid Mailflare backup");
	return value;
}

function isDatabaseBackupDocument(value: unknown): value is DatabaseBackupDocument {
	if (!value || typeof value !== "object") return false;
	const document = value as Partial<DatabaseBackupDocument>;
	if (document.format !== "mailflare-database-backup" || document.version !== 1 || !document.tables) return false;
	if (!REQUIRED_BACKUP_TABLES.every((table) => Array.isArray(document.tables?.[table]))) return false;
	return BACKUP_TABLES.every((table) => {
		const rows = document.tables?.[table];
		return rows === undefined || Array.isArray(rows);
	});
}

function createInsertStatement(db: D1Database, table: DatabaseBackupTable, row: DatabaseRecord) {
	const columns = Object.keys(row);
	if (columns.length === 0) throw new Error(`Backup contains an invalid ${table} record`);
	const placeholders = columns.map(() => "?").join(", ");
	const identifiers = columns.map((column) => `\`${column.replaceAll("`", "``")}\``).join(", ");
	return db.prepare(`INSERT INTO ${table} (${identifiers}) VALUES (${placeholders})`).bind(...columns.map((column) => row[column]));
}

/** Backups written before a table joined BACKUP_TABLES simply omit it. */
function fillMissingBackupTables(document: DatabaseBackupDocument): void {
	for (const table of BACKUP_TABLES) {
		if (!document.tables[table]) document.tables[table] = [];
	}
}

function validateDatabaseBackup(document: DatabaseBackupDocument): void {
	for (const table of BACKUP_TABLES) {
		for (const row of document.tables[table]) {
			if (!row || typeof row !== "object" || Array.isArray(row)) {
				throw new Error(`Backup contains an invalid ${table} record`);
			}
		}
	}
}
