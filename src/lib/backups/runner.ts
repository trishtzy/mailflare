import { and, eq, inArray, lt } from "drizzle-orm";
import { getDb } from "@/db";
import { backups } from "@/db/schema";
import { writeDatabaseRecords } from "./export";
import { createScheduledBackupIfDue, failStaleBackups, getBackupSettings } from "./service";
import { BACKUP_PART_BYTES, BACKUP_PREFIX, createBackupFilename, createPartSplitter } from "./utils";

export async function runDatabaseBackup(env: CloudflareEnv, backupId: string): Promise<void> {
	const db = getDb(env);
	try {
		await db
			.update(backups)
			.set({ status: "running", startedAt: new Date() })
			.where(eq(backups.id, backupId));

		const filename = createBackupFilename(new Date());
		const r2Key = `${BACKUP_PREFIX}/${backupId}/${filename}`;
		const size = await uploadDatabaseRecords(env, r2Key, backupId);

		await db
			.update(backups)
			.set({
				status: "completed",
				filename,
				r2Key,
				size,
				completedAt: new Date(),
				error: null,
			})
			.where(eq(backups.id, backupId));
		await deleteExpiredBackups(env);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Backup failed";
		await db
			.update(backups)
			.set({ status: "failed", error: message, completedAt: new Date() })
			.where(eq(backups.id, backupId));
		throw error;
	}
}

/**
 * Streams the backup into R2 as a multipart upload, a part at a time, and
 * answers its size. A plain put would need the whole document in memory.
 */
async function uploadDatabaseRecords(env: CloudflareEnv, r2Key: string, backupId: string): Promise<number> {
	const upload = await env.BUCKET.createMultipartUpload(r2Key, {
		httpMetadata: { contentType: "application/json" },
		customMetadata: { backupId },
	});
	try {
		const parts: R2UploadedPart[] = [];
		const splitter = createPartSplitter(BACKUP_PART_BYTES, async (part) => {
			parts.push(await upload.uploadPart(parts.length + 1, part));
		});
		await writeDatabaseRecords(env.DB, (chunk) => splitter.push(chunk));
		const size = await splitter.finish();
		await upload.complete(parts);
		return size;
	} catch (error) {
		await upload.abort().catch(() => undefined);
		throw error;
	}
}

export async function runScheduledDatabaseBackup(env: CloudflareEnv, now: Date): Promise<void> {
	await failStaleBackups(env, now);
	const backupId = await createScheduledBackupIfDue(env, now);
	if (backupId) {
		await runDatabaseBackup(env, backupId);
		return;
	}
	await deleteExpiredBackups(env);
}

export async function deleteExpiredBackups(env: CloudflareEnv): Promise<number> {
	const settings = await getBackupSettings(env);
	if (!settings?.retentionEnabled) return 0;

	const cutoff = new Date(Date.now() - settings.retentionDays * 86_400_000);
	const db = getDb(env);
	const expired = await db
		.select()
		.from(backups)
		.where(
			and(
				lt(backups.createdAt, cutoff),
				inArray(backups.status, ["completed", "failed"]),
			),
		);
	for (const backup of expired) {
		if (backup.r2Key) await env.BUCKET.delete(backup.r2Key);
		await db.delete(backups).where(eq(backups.id, backup.id));
	}
	return expired.length;
}
