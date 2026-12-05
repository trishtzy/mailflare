import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { deleteEmailRoutingRuleForAddress, ensureEmailRoutingRuleToWorker } from "@/lib/cloudflare-api";
import { workerCatchAllCovers } from "@/lib/domains/catch-all-routing";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "./access";
import type { CreateMailboxAliasInput, MailboxAliasDomain, MailboxAliasRow, UpdateMailboxAliasInput } from "./aliases-types";
import { ALIAS_LOCAL_PART_PATTERN, generateAliasLocalPart, normalizeAliasLabel } from "./aliases-utils";

/** A refusal the caller shows as is, with the HTTP status the API answers. */
export class MailboxAliasError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
		this.name = "MailboxAliasError";
	}
}

type Actor = Pick<SessionUser, "id" | "role">;
type ManagedMailbox = { id: string; domainId: string; localPart: string };

/** The mailbox, when `user` may manage it. Checked here, not left to a cached list. */
export async function getManagedMailbox(db: AppDatabase, user: Actor, mailboxId: string): Promise<ManagedMailbox | null> {
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) return null;
	return { id: access.mailbox.id, domainId: access.mailbox.domainId, localPart: access.mailbox.localPart };
}

async function requireManagedMailbox(db: AppDatabase, user: Actor, mailboxId: string): Promise<ManagedMailbox> {
	const mailbox = await getManagedMailbox(db, user, mailboxId);
	if (!mailbox) throw new MailboxAliasError("Mailbox not found", 404);
	return mailbox;
}

export function listMailboxAliases(db: AppDatabase, mailboxId: string): Promise<MailboxAliasRow[]> {
	return db
		.select({
			id: mailboxAliases.id,
			domainId: mailboxAliases.domainId,
			localPart: mailboxAliases.localPart,
			hostname: domains.hostname,
			label: mailboxAliases.label,
			disabled: mailboxAliases.disabled,
			createdAt: mailboxAliases.createdAt,
		})
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(eq(mailboxAliases.mailboxId, mailboxId))
		// created_at is in whole seconds; rowid keeps two made in the same second in order.
		.orderBy(asc(mailboxAliases.createdAt), sql`${mailboxAliases}.rowid`);
}

/** Domains an alias of this mailbox may live on: the active ones of whoever owns its domain. */
export async function listAliasDomains(db: AppDatabase, mailbox: Pick<ManagedMailbox, "domainId">): Promise<MailboxAliasDomain[]> {
	const [owner] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!owner?.userId) return [];
	return db
		.select({ id: domains.id, hostname: domains.hostname })
		.from(domains)
		.where(and(eq(domains.userId, owner.userId), eq(domains.status, "active")))
		.orderBy(asc(domains.hostname));
}

async function addressTaken(db: AppDatabase, domainId: string, localPart: string): Promise<"mailbox" | "alias" | null> {
	const [existingMailbox] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(eq(mailboxes.domainId, domainId), eq(mailboxes.localPart, localPart)))
		.limit(1);
	if (existingMailbox) return "mailbox";
	const [existingAlias] = await db
		.select({ id: mailboxAliases.id })
		.from(mailboxAliases)
		.where(and(eq(mailboxAliases.domainId, domainId), eq(mailboxAliases.localPart, localPart)))
		.limit(1);
	return existingAlias ? "alias" : null;
}

/**
 * Makes sure Cloudflare hands mail for an alias to the Worker. Where the zone's
 * catch-all already does (the domain is the zone's apex and its catch-all
 * targets the Worker, as provisioning sets it), no rule is made: a zone holds
 * 200 rules, and disposable aliases would use them up. An alias made this way
 * depends on that catch-all; turning it on again re-checks.
 */
async function ensureAliasRouting(env: CloudflareEnv, domain: { zoneId: string; hostname: string }, localPart: string): Promise<void> {
	if (await workerCatchAllCovers(env, domain.zoneId, domain.hostname)) return;
	await ensureEmailRoutingRuleToWorker(env, domain.zoneId, `${localPart}@${domain.hostname}`);
}

const GENERATE_ATTEMPTS = 5;

/**
 * Adds an alias and, where the zone's catch-all does not already cover it, its
 * Cloudflare routing rule; the row is taken back when the rule cannot be made. With no `localPart` the address is random (a disposable
 * alias), retried while it happens to be taken.
 */
export async function createMailboxAlias(
	env: CloudflareEnv,
	db: AppDatabase,
	user: Actor,
	mailboxId: string,
	input: CreateMailboxAliasInput,
): Promise<MailboxAliasRow> {
	const mailbox = await requireManagedMailbox(db, user, mailboxId);
	const available = await listAliasDomains(db, mailbox);
	if (!available.some((item) => item.id === input.domainId)) throw new MailboxAliasError("Domain not found", 404);
	const [domain] = await db
		.select({ id: domains.id, hostname: domains.hostname, zoneId: domains.zoneId })
		.from(domains)
		.where(eq(domains.id, input.domainId))
		.limit(1);
	if (!domain) throw new MailboxAliasError("Domain not found", 404);

	const typed = (input.localPart ?? "").trim().toLowerCase();
	if (typed && (typed.length > 64 || !ALIAS_LOCAL_PART_PATTERN.test(typed))) {
		throw new MailboxAliasError("Enter a valid alias username and domain", 400);
	}
	const label = normalizeAliasLabel(input.label);

	let alias: { id: string; localPart: string } | null = null;
	for (let attempt = 0; attempt < (typed ? 1 : GENERATE_ATTEMPTS) && !alias; attempt++) {
		const localPart = typed || generateAliasLocalPart();
		const taken = await addressTaken(db, domain.id, localPart);
		if (taken && typed) {
			throw new MailboxAliasError(taken === "mailbox" ? "A mailbox already uses this address" : "An alias already uses this address", 409);
		}
		if (taken) continue;
		const id = newId("als");
		const inserted = await db
			.insert(mailboxAliases)
			.values({ id, mailboxId: mailbox.id, domainId: domain.id, localPart, label })
			.onConflictDoNothing()
			.returning({ id: mailboxAliases.id });
		if (inserted.length > 0) alias = { id, localPart };
		else if (typed) throw new MailboxAliasError("An alias already uses this address", 409);
	}
	if (!alias) throw new MailboxAliasError("Could not find a free address. Please try again.", 409);

	try {
		await ensureAliasRouting(env, domain, alias.localPart);
	} catch (error) {
		console.error("ensureEmailRoutingRuleToWorker", error);
		await db.delete(mailboxAliases).where(eq(mailboxAliases.id, alias.id));
		throw new MailboxAliasError("Failed to create the Cloudflare Email Routing rule for this alias. Please try again.", 502);
	}

	const created = (await listMailboxAliases(db, mailbox.id)).find((row) => row.id === alias.id);
	if (!created) throw new MailboxAliasError("Alias not found", 404);
	return created;
}

async function findAlias(db: AppDatabase, mailboxId: string, aliasId: string) {
	const [alias] = await db
		.select({
			id: mailboxAliases.id,
			domainId: mailboxAliases.domainId,
			localPart: mailboxAliases.localPart,
			disabled: mailboxAliases.disabled,
			hostname: domains.hostname,
			zoneId: domains.zoneId,
		})
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(and(eq(mailboxAliases.id, aliasId), eq(mailboxAliases.mailboxId, mailboxId)))
		.limit(1);
	if (!alias) throw new MailboxAliasError("Alias not found", 404);
	return alias;
}

/**
 * Changes an alias's note or turns it off and on. Turning it off keeps the
 * Cloudflare rule, because routing rejects the mail itself (a missing rule
 * would hand it to the zone's catch-all); turning it on makes sure the rule is
 * still there. Answers with the alias's address.
 */
export async function updateMailboxAlias(
	env: CloudflareEnv,
	db: AppDatabase,
	user: Actor,
	mailboxId: string,
	aliasId: string,
	input: UpdateMailboxAliasInput,
): Promise<string> {
	const mailbox = await requireManagedMailbox(db, user, mailboxId);
	const alias = await findAlias(db, mailbox.id, aliasId);
	const values: { label?: string | null; disabled?: boolean } = {};
	if (input.label !== undefined) values.label = normalizeAliasLabel(input.label);
	if (input.disabled !== undefined && input.disabled !== alias.disabled) values.disabled = input.disabled;
	const address = `${alias.localPart}@${alias.hostname}`;
	if (Object.keys(values).length === 0) return address;

	if (values.disabled === false) {
		try {
			await ensureAliasRouting(env, alias, alias.localPart);
		} catch (error) {
			console.error("ensureEmailRoutingRuleToWorker", error);
			throw new MailboxAliasError("Failed to restore the Cloudflare Email Routing rule for this alias. Please try again.", 502);
		}
	}
	await db.update(mailboxAliases).set(values).where(eq(mailboxAliases.id, alias.id));
	return address;
}

export async function deleteMailboxAlias(
	env: CloudflareEnv,
	db: AppDatabase,
	user: Actor,
	mailboxId: string,
	aliasId: string,
): Promise<string> {
	const mailbox = await requireManagedMailbox(db, user, mailboxId);
	const alias = await findAlias(db, mailbox.id, aliasId);

	// Keep the Cloudflare rule when the address still resolves through a
	// use-all-domains mailbox on the same address. An alias the catch-all
	// covered has no rule, and the delete finds nothing.
	const [domainAliasMailbox] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(
			eq(mailboxes.localPart, alias.localPart),
			eq(mailboxes.useAllDomains, true),
			eq(mailboxes.disabled, false),
			ne(mailboxes.id, mailbox.id),
		))
		.limit(1);

	if (!domainAliasMailbox) {
		try {
			await deleteEmailRoutingRuleForAddress(env, alias.zoneId, `${alias.localPart}@${alias.hostname}`);
		} catch (error) {
			console.error("deleteEmailRoutingRuleForAddress", error);
			throw new MailboxAliasError("Failed to remove the Cloudflare Email Routing rule for this alias. Please try again.", 502);
		}
	}

	await db.delete(mailboxAliases).where(eq(mailboxAliases.id, alias.id));
	return `${alias.localPart}@${alias.hostname}`;
}
