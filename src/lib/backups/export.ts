import type { DatabaseBackupDocument, DatabaseBackupTable, DatabaseRecord } from "./types";
import { BACKUP_PAGE_FIRST_ROWS, isResultTooLarge, mergeLegacyMessageBodies, nextPageRows } from "./utils";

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

const PAGE_KEY = "__backup_rowid";

/**
 * Writes the backup document to `write` piece by piece, so neither a table nor
 * the document is ever held whole: D1 refuses an answer over 50 MB and a Worker
 * has 128 MB. Each table is read in rowid order, a page at a time, sized from
 * what the page before weighed. The bytes are the same version 1 document
 * restoreDatabaseRecords reads.
 */
export async function writeDatabaseRecords(db: D1Database, write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
	await assertBackupTablesCoverDatabase(db);
	const encoder = new TextEncoder();
	const head = { format: "mailflare-database-backup", version: 1, createdAt: new Date().toISOString() };
	await write(encoder.encode(`${JSON.stringify(head).slice(0, -1)},"tables":{`));
	for (const [index, table] of BACKUP_TABLES.entries()) {
		await write(encoder.encode(`${index ? "," : ""}${JSON.stringify(table)}:[`));
		let after = 0;
		let limit = BACKUP_PAGE_FIRST_ROWS;
		let written = false;
		for (;;) {
			const rows = await readPage(db, table, after, limit).catch((error) => {
				if (limit === 1 || !isResultTooLarge(error)) throw error;
				return null;
			});
			if (!rows) {
				limit = Math.max(1, Math.floor(limit / 2));
				continue;
			}
			if (rows.length === 0) break;
			after = rows[rows.length - 1][PAGE_KEY] as number;
			const text = rows.map((row) => { delete row[PAGE_KEY]; return JSON.stringify(row); }).join(",");
			const chunk = encoder.encode(written ? `,${text}` : text);
			written = true;
			await write(chunk);
			if (rows.length < limit) break;
			limit = nextPageRows(rows.length, chunk.byteLength);
		}
		await write(encoder.encode("]"));
	}
	await write(encoder.encode("}}"));
}

async function readPage(db: D1Database, table: DatabaseBackupTable, after: number, limit: number): Promise<DatabaseRecord[]> {
	const result = await db
		.prepare(`SELECT rowid AS ${PAGE_KEY}, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
		.bind(after, limit)
		.all<DatabaseRecord>();
	return result.results;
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
