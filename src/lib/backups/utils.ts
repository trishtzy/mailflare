import type { BackupScheduleType, DatabaseBackupDocument, DatabaseRecord } from "./types";

export const BACKUP_SETTINGS_ID = "default";
export const BACKUP_PREFIX = "backups/database";

export function isBackupDue(
	scheduleType: BackupScheduleType,
	scheduleValue: number | null,
	now: Date,
): boolean {
	if (scheduleType === "daily") return true;
	if (scheduleType === "weekly") return now.getUTCDay() === scheduleValue;
	return now.getUTCDate() === scheduleValue;
}

export function getUtcDayBounds(now: Date): { start: number; end: number } {
	const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return { start, end: start + 86_400_000 };
}

export function createBackupFilename(now: Date): string {
	return `mailflare-${now.toISOString().replace(/[:.]/g, "-")}.json`;
}

/** Moves records from the pre-0019 body table into their message records. */
export function mergeLegacyMessageBodies(document: DatabaseBackupDocument): void {
	const tables = document.tables as Record<string, DatabaseRecord[]>;
	const bodyRows = tables.message_bodies;
	if (!bodyRows) return;

	const bodiesByMessageId = new Map<string, DatabaseRecord>();
	for (const body of bodyRows) {
		if (!isDatabaseRecord(body) || typeof body.message_id !== "string") {
			throw new Error("Backup contains an invalid message_bodies record");
		}
		bodiesByMessageId.set(body.message_id, body);
	}

	for (const message of tables.messages) {
		const body = bodiesByMessageId.get(message.id as string);
		if (!body) continue;
		copyMissingBodyField(message, body, "text_body");
		copyMissingBodyField(message, body, "html_body");
		copyMissingBodyField(message, body, "raw_r2_key");
	}

	delete tables.message_bodies;
}

function copyMissingBodyField(
	message: DatabaseRecord,
	body: DatabaseRecord,
	field: "text_body" | "html_body" | "raw_r2_key",
): void {
	if (!(field in message) && field in body) message[field] = body[field];
}

function isDatabaseRecord(value: unknown): value is DatabaseRecord {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** R2 wants every part of an upload but the last to be one size, at least 5 MiB. */
export const BACKUP_PART_BYTES = 8 * 1024 * 1024;
/** How much of a table one query should bring back: far under D1's 50 MB answer limit and a Worker's 128 MB. */
export const BACKUP_PAGE_TARGET_BYTES = 4 * 1024 * 1024;
/** A row can be 2 MB, so the first page of a table is small until its row size is known. */
export const BACKUP_PAGE_FIRST_ROWS = 20;
export const BACKUP_PAGE_MAX_ROWS = 20_000;
/** A run that has not recorded a result after this long was stopped before it could. */
export const BACKUP_STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * How many rows to ask for next, from what the last page weighed: aim at the
 * byte target, at most four times the last page so one run of small rows
 * cannot ask for a huge page of large ones.
 */
export function nextPageRows(lastRows: number, lastBytes: number, targetBytes = BACKUP_PAGE_TARGET_BYTES): number {
	if (lastRows <= 0 || lastBytes <= 0) return BACKUP_PAGE_FIRST_ROWS;
	const fitting = Math.floor((lastRows * targetBytes) / lastBytes);
	return Math.max(1, Math.min(fitting, lastRows * 4, BACKUP_PAGE_MAX_ROWS));
}

/** D1 refuses an answer over its size limit; a smaller page is the way through. */
export function isResultTooLarge(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /maximum response size|result (is )?too large|exceeded .*size limit/i.test(message);
}

/**
 * Cuts a stream of chunks into parts of exactly `partBytes`, handing each to
 * `upload` as it fills; `finish` hands over what is left (possibly nothing).
 */
export function createPartSplitter(partBytes: number, upload: (part: Uint8Array) => Promise<void>) {
	let part = new Uint8Array(partBytes);
	let filled = 0;
	let total = 0;
	return {
		async push(chunk: Uint8Array): Promise<void> {
			total += chunk.byteLength;
			let offset = 0;
			while (offset < chunk.byteLength) {
				const take = Math.min(partBytes - filled, chunk.byteLength - offset);
				part.set(chunk.subarray(offset, offset + take), filled);
				filled += take;
				offset += take;
				if (filled === partBytes) {
					const full = part;
					part = new Uint8Array(partBytes);
					filled = 0;
					await upload(full);
				}
			}
		},
		async finish(): Promise<number> {
			if (filled > 0) await upload(part.subarray(0, filled));
			filled = 0;
			return total;
		},
	};
}
