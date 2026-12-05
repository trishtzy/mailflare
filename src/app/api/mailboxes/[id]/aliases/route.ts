import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import {
	MailboxAliasError,
	createMailboxAlias,
	deleteMailboxAlias,
	getManagedMailbox,
	listAliasDomains,
	listMailboxAliases,
	updateMailboxAlias,
} from "@/lib/mailboxes/aliases";
import { createMailboxAliasSchema, updateMailboxAliasSchema } from "@/lib/validators";
import type { MailboxRouteParams } from "../types";

function failure(error: unknown) {
	if (error instanceof MailboxAliasError) {
		return NextResponse.json({ error: error.message }, { status: error.status });
	}
	throw error;
}

export async function GET(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const db = getDb(env);
	const mailbox = await getManagedMailbox(db, user, id);
	if (!mailbox) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });

	const [aliases, availableDomains] = await Promise.all([
		listMailboxAliases(db, id),
		listAliasDomains(db, mailbox),
	]);
	return NextResponse.json({ aliases, availableDomains });
}

export async function POST(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const parsed = createMailboxAliasSchema.safeParse(await request.json());
	if (!parsed.success) {
		return NextResponse.json({ error: "Enter a valid alias username and domain" }, { status: 400 });
	}

	const db = getDb(env);
	try {
		const alias = await createMailboxAlias(env, db, user, id, parsed.data);
		return NextResponse.json({ alias, aliases: await listMailboxAliases(db, id) });
	} catch (error) {
		return failure(error);
	}
}

export async function PATCH(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const aliasId = new URL(request.url).searchParams.get("aliasId");
	if (!aliasId) return NextResponse.json({ error: "Alias is required" }, { status: 400 });
	const parsed = updateMailboxAliasSchema.safeParse(await request.json());
	if (!parsed.success) return NextResponse.json({ error: "Enter a valid note" }, { status: 400 });

	const db = getDb(env);
	try {
		await updateMailboxAlias(env, db, user, id, aliasId, parsed.data);
		return NextResponse.json({ aliases: await listMailboxAliases(db, id) });
	} catch (error) {
		return failure(error);
	}
}

export async function DELETE(request: Request, { params }: MailboxRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const aliasId = new URL(request.url).searchParams.get("aliasId");
	if (!aliasId) return NextResponse.json({ error: "Alias is required" }, { status: 400 });

	const db = getDb(env);
	try {
		await deleteMailboxAlias(env, db, user, id, aliasId);
		return NextResponse.json({ aliases: await listMailboxAliases(db, id) });
	} catch (error) {
		return failure(error);
	}
}
