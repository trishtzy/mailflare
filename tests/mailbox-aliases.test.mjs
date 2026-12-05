import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Disposable aliases: a generated address, a note, and a switch. The part that
 * matters most is routing: an alias that is off must reject its mail, not let
 * a catch-all deliver it. These run the real queries against the self-hosted
 * runtime's SQLite database with every migration applied; the domain's zone is
 * "manual", so no Cloudflare call is made.
 */
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(join(cacheDir, "mailflare-aliases-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createDb, schema } from "./src/db/index.ts";
			export { resolveInboundAddress, DISABLED_ALIAS_REJECT_REASON } from "./src/lib/email/routing.ts";
			export { getMailboxAliasAddresses, getMailboxDomainAddressesByMailbox } from "./src/lib/mailboxes/domain-addresses.ts";
			export { MailboxAliasError, createMailboxAlias, updateMailboxAlias, deleteMailboxAlias, listMailboxAliases } from "./src/lib/mailboxes/aliases.ts";
			export { generateAliasLocalPart, proquint, normalizeAliasLabel, GENERATED_ALIAS_PATTERN, ALIAS_LABEL_MAX } from "./src/lib/mailboxes/aliases-utils.ts";
			export { catchAllRoutesToWorker } from "./src/lib/domains/catch-all-routing.ts";
			export { normalizeRecipientLocalPart } from "./src/lib/email/recipient-address.ts";
			export { renderAliasesMain, aliasesHref } from "./src/lib/v2/render/aliases.ts";
			export { renderNav } from "./src/lib/v2/render/layout.ts";
			export { parseV2Path, safeReturnPath } from "./src/lib/v2/paths.ts";
		`,
		resolveDir: root,
		sourcefile: "aliases-test-entry.js",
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

const owner = { id: "usr_owner", role: "user" };
const stranger = { id: "usr_other", role: "user" };
const env = {};
let count = 0;

/** A database with one owner, the domain example.com and the mailbox me@example.com. */
async function openDatabase() {
	count += 1;
	const database = new m.SqliteDatabase(join(outDir, `db-${count}.sqlite`));
	after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle", "migrations"));
	const db = m.createDb(database);
	const { users, domains, mailboxes } = m.schema;
	await db.insert(users).values([
		{ id: owner.id, email: "me@example.com", passwordHash: "x", name: "Owner" },
		{ id: stranger.id, email: "other@example.com", passwordHash: "x", name: "Other" },
	]);
	await db.insert(domains).values({ id: "dom_1", userId: owner.id, hostname: "example.com", zoneId: "manual", status: "active" });
	await db.insert(mailboxes).values({ id: "mbx_1", userId: owner.id, domainId: "dom_1", localPart: "me", useAllDomains: false });
	return db;
}

async function addCatchAll(db) {
	await db.insert(m.schema.routingRules).values({
		id: "rule_all",
		userId: owner.id,
		domainId: "dom_1",
		scope: "domain",
		pattern: "*",
		mailboxId: "mbx_1",
		action: "store",
	});
}

test("a generated address is three pronounceable groups, with nothing routing would fold away", () => {
	const seen = new Set();
	for (let index = 0; index < 500; index++) {
		const localPart = m.generateAliasLocalPart();
		assert.match(localPart, m.GENERATED_ALIAS_PATTERN);
		assert.equal(localPart.length, 17);
		assert.equal(m.normalizeRecipientLocalPart(localPart), localPart);
		seen.add(localPart);
	}
	assert.equal(seen.size, 500);
});

test("proquints follow the published encoding, one for each 16-bit value", () => {
	// The specification's own examples: 127.0.0.1 is lusab-babad, 63.84.220.193 is gutih-tugad.
	assert.equal(`${m.proquint(0x7f00)}-${m.proquint(0x0001)}`, "lusab-babad");
	assert.equal(`${m.proquint(0x3f54)}-${m.proquint(0xdcc1)}`, "gutih-tugad");
	const all = new Set();
	for (let value = 0; value < 65536; value++) all.add(m.proquint(value));
	assert.equal(all.size, 65536);
});

test("the generator writes exactly the six random bytes it asks for", () => {
	let asked = 0;
	const localPart = m.generateAliasLocalPart((buffer) => {
		asked += 1;
		assert.equal(buffer.length, 6);
		buffer.set([0x7f, 0x00, 0x00, 0x01, 0x3f, 0x54]);
		return buffer;
	});
	assert.equal(asked, 1);
	assert.equal(localPart, "lusab-babad-gutih");
});

test("a note is one trimmed line, capped, and empty means none", () => {
	assert.equal(m.normalizeAliasLabel("  shop \n newsletter  "), "shop newsletter");
	assert.equal(m.normalizeAliasLabel("   "), null);
	assert.equal(m.normalizeAliasLabel(null), null);
	assert.equal(m.normalizeAliasLabel("x".repeat(500)).length, m.ALIAS_LABEL_MAX);
});

test("mail to an alias is stored; once the alias is off it is rejected, even under a catch-all", async () => {
	const db = await openDatabase();
	await addCatchAll(db);
	const alias = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "Shop", label: " a shop " });
	assert.equal(alias.localPart, "shop");
	assert.equal(alias.label, "a shop");
	assert.equal(alias.disabled, false);

	const on = await m.resolveInboundAddress(db, "shop@example.com", "someone@elsewhere.test");
	assert.equal(on.action, "store");
	assert.equal(on.mailbox.mailboxId, "mbx_1");

	assert.equal(await m.updateMailboxAlias(env, db, owner, "mbx_1", alias.id, { disabled: true }), "shop@example.com");
	for (const address of ["shop@example.com", "SHOP+tag@example.com", "s.hop@example.com"]) {
		const off = await m.resolveInboundAddress(db, address, "someone@elsewhere.test");
		assert.deepEqual(off, { action: "reject", rejectReason: m.DISABLED_ALIAS_REJECT_REASON }, address);
	}
	assert.doesNotMatch(m.DISABLED_ALIAS_REJECT_REASON, /alias|disabled|off/i);

	// The catch-all still takes addresses nobody claimed, and the mailbox its own.
	assert.equal((await m.resolveInboundAddress(db, "anything@example.com")).ruleId, "rule_all");
	assert.equal((await m.resolveInboundAddress(db, "me@example.com")).mailbox.mailboxId, "mbx_1");

	await m.updateMailboxAlias(env, db, owner, "mbx_1", alias.id, { disabled: false });
	assert.equal((await m.resolveInboundAddress(db, "shop@example.com")).action, "store");
});

test("a mailbox cannot send as an alias that is off, but the address stays taken", async () => {
	const db = await openDatabase();
	const kept = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "kept" });
	const off = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "off" });
	await m.updateMailboxAlias(env, db, owner, "mbx_1", off.id, { disabled: true });

	assert.deepEqual(await m.getMailboxAliasAddresses(db, "mbx_1"), ["kept@example.com"]);
	const byMailbox = await m.getMailboxDomainAddressesByMailbox(db, [{ id: "mbx_1", domainId: "dom_1", localPart: "me", useAllDomains: false }]);
	assert.deepEqual(byMailbox.get("mbx_1"), ["me@example.com", "kept@example.com"]);

	await assert.rejects(
		m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "off" }),
		(error) => error instanceof m.MailboxAliasError && error.status === 409,
	);
	assert.equal(kept.disabled, false);
});

test("an empty name makes a random alias; notes change; deleting frees the address", async () => {
	const db = await openDatabase();
	const first = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "", label: "newsletter" });
	const second = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1" });
	assert.match(first.localPart, m.GENERATED_ALIAS_PATTERN);
	assert.notEqual(first.localPart, second.localPart);
	assert.equal(first.hostname, "example.com");
	assert.equal((await m.resolveInboundAddress(db, `${first.localPart}@example.com`)).mailbox.mailboxId, "mbx_1");

	await m.updateMailboxAlias(env, db, owner, "mbx_1", first.id, { label: "" });
	await m.updateMailboxAlias(env, db, owner, "mbx_1", second.id, { label: "bank" });
	const listed = await m.listMailboxAliases(db, "mbx_1");
	assert.deepEqual(listed.map((alias) => [alias.id, alias.label, alias.disabled]), [[first.id, null, false], [second.id, "bank", false]]);

	assert.equal(await m.deleteMailboxAlias(env, db, owner, "mbx_1", first.id), `${first.localPart}@example.com`);
	assert.equal(await m.resolveInboundAddress(db, `${first.localPart}@example.com`), null);
	assert.equal((await m.listMailboxAliases(db, "mbx_1")).length, 1);
});

test("only someone who manages the mailbox can touch its aliases, and names are validated", async () => {
	const db = await openDatabase();
	const alias = await m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "mine" });
	const refused = (status) => (error) => error instanceof m.MailboxAliasError && error.status === status;
	await assert.rejects(m.createMailboxAlias(env, db, stranger, "mbx_1", { domainId: "dom_1" }), refused(404));
	await assert.rejects(m.updateMailboxAlias(env, db, stranger, "mbx_1", alias.id, { disabled: true }), refused(404));
	await assert.rejects(m.deleteMailboxAlias(env, db, stranger, "mbx_1", alias.id), refused(404));
	await assert.rejects(m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_nope" }), refused(404));
	await assert.rejects(m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "no spaces" }), refused(400));
	await assert.rejects(m.createMailboxAlias(env, db, owner, "mbx_1", { domainId: "dom_1", localPart: "me" }), refused(409));
	await assert.rejects(m.updateMailboxAlias(env, db, owner, "mbx_1", "als_nope", { disabled: true }), refused(404));
	assert.equal((await m.listMailboxAliases(db, "mbx_1"))[0].disabled, false);
});

/**
 * A stand-in for the Cloudflare API of one zone: its name, its catch-all, and
 * `ruleCount` literal rules already there. Records every request made.
 */
function stubCloudflare(t, { zoneName, catchAll, ruleCount = 0 }) {
	const calls = [];
	const rules = Array.from({ length: ruleCount }, (_, index) => ({ id: `r${index}`, enabled: true, matchers: [{ type: "literal", field: "to", value: `old${index}@${zoneName}` }], actions: [{ type: "worker", value: ["mailflare"] }] }));
	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		const { pathname, searchParams } = new URL(url);
		const method = init.method ?? "GET";
		calls.push(`${method} ${pathname.replace("/client/v4/zones/zone_1", "") || "/"}${searchParams.size ? `?${searchParams}` : ""}`);
		const ok = (result) => new Response(JSON.stringify({ success: true, result }), { headers: { "Content-Type": "application/json" } });
		if (pathname.endsWith("/zones/zone_1")) return ok({ id: "zone_1", name: zoneName });
		if (pathname.endsWith("/rules/catch_all")) return ok(catchAll);
		if (pathname.endsWith("/email/routing/rules") && method === "GET") {
			const page = Number(searchParams.get("page"));
			const size = Number(searchParams.get("per_page"));
			return ok(rules.slice((page - 1) * size, page * size));
		}
		if (pathname.endsWith("/email/routing/rules") && method === "POST") {
			const rule = { id: `r${rules.length}`, ...JSON.parse(init.body) };
			rules.push(rule);
			return ok(rule);
		}
		const removed = pathname.match(/\/email\/routing\/rules\/(r\d+)$/);
		if (removed && method === "DELETE") {
			rules.splice(rules.findIndex((rule) => rule.id === removed[1]), 1);
			return ok({});
		}
		return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: `unexpected ${method} ${pathname}` }] }), { status: 404 });
	});
	return { calls, rules };
}

const cfEnv = { CF_TOKEN: "test-token" };
const toWorker = { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: ["mailflare"] }] };

async function openCloudflareDatabase(hostname = "example.com") {
	const db = await openDatabase();
	await db.update(m.schema.domains).set({ zoneId: "zone_1", hostname });
	return db;
}

test("a catch-all counts only when it is on and sends everything to this Worker", () => {
	assert.equal(m.catchAllRoutesToWorker(toWorker, "mailflare"), true);
	assert.equal(m.catchAllRoutesToWorker({ ...toWorker, enabled: false }, "mailflare"), false);
	assert.equal(m.catchAllRoutesToWorker({ ...toWorker, actions: [{ type: "worker", value: ["another"] }] }, "mailflare"), false);
	assert.equal(m.catchAllRoutesToWorker({ ...toWorker, actions: [{ type: "forward", value: ["me@elsewhere.test"] }] }, "mailflare"), false);
	assert.equal(m.catchAllRoutesToWorker({ ...toWorker, actions: [{ type: "drop" }] }, "mailflare"), false);
	assert.equal(m.catchAllRoutesToWorker({ ...toWorker, actions: [] }, "mailflare"), false);
	assert.equal(m.catchAllRoutesToWorker(null, "mailflare"), false);
});

test("an alias makes no Cloudflare rule where the zone's catch-all already reaches the Worker", async (t) => {
	const db = await openCloudflareDatabase();
	const cf = stubCloudflare(t, { zoneName: "example.com", catchAll: toWorker });
	const alias = await m.createMailboxAlias(cfEnv, db, owner, "mbx_1", { domainId: "dom_1" });
	assert.deepEqual(cf.calls, ["GET /", "GET /email/routing/rules/catch_all"]);
	assert.equal(cf.rules.length, 0);

	// Off needs no call at all; on again re-checks the catch-all.
	cf.calls.length = 0;
	await m.updateMailboxAlias(cfEnv, db, owner, "mbx_1", alias.id, { disabled: true });
	assert.deepEqual(cf.calls, []);
	await m.updateMailboxAlias(cfEnv, db, owner, "mbx_1", alias.id, { disabled: false });
	assert.deepEqual(cf.calls, ["GET /", "GET /email/routing/rules/catch_all"]);

	// Deleting looks for a rule (an alias from before this had one) and finds none to remove.
	cf.calls.length = 0;
	await m.deleteMailboxAlias(cfEnv, db, owner, "mbx_1", alias.id);
	assert.deepEqual(cf.calls, ["GET /email/routing/rules?page=1&per_page=50"]);
});

test("an alias still gets its own rule when the catch-all goes elsewhere, and every page of rules is read", async (t) => {
	const db = await openCloudflareDatabase();
	const cf = stubCloudflare(t, { zoneName: "example.com", catchAll: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "drop" }] }, ruleCount: 120 });
	const alias = await m.createMailboxAlias(cfEnv, db, owner, "mbx_1", { domainId: "dom_1", localPart: "shop" });
	assert.deepEqual(cf.calls, [
		"GET /",
		"GET /email/routing/rules/catch_all",
		"GET /email/routing/rules?page=1&per_page=50",
		"GET /email/routing/rules?page=2&per_page=50",
		"GET /email/routing/rules?page=3&per_page=50",
		"POST /email/routing/rules",
	]);
	assert.deepEqual(cf.rules[120].matchers, [{ type: "literal", field: "to", value: "shop@example.com" }]);

	// The rule sits on the third page; deleting the alias must find it there.
	await m.deleteMailboxAlias(cfEnv, db, owner, "mbx_1", alias.id);
	assert.equal(cf.calls.at(-1), "DELETE /email/routing/rules/r120");
	assert.equal(cf.rules.length, 120);
});

test("an alias on a subdomain keeps its rule: Cloudflare's catch-all covers the apex only", async (t) => {
	const db = await openCloudflareDatabase("mail.example.com");
	const cf = stubCloudflare(t, { zoneName: "example.com", catchAll: toWorker });
	await m.createMailboxAlias(cfEnv, db, owner, "mbx_1", { domainId: "dom_1", localPart: "shop" });
	assert.deepEqual(cf.calls, ["GET /", "GET /email/routing/rules?page=1&per_page=50", "POST /email/routing/rules"]);
	assert.equal(cf.rules[0].matchers[0].value, "shop@mail.example.com");
});

test("when Cloudflare cannot be read the alias is refused and not left behind", async (t) => {
	const db = await openCloudflareDatabase();
	t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 }));
	t.mock.method(console, "error", () => {});
	await assert.rejects(
		m.createMailboxAlias(cfEnv, db, owner, "mbx_1", { domainId: "dom_1" }),
		(error) => error instanceof m.MailboxAliasError && error.status === 502,
	);
	assert.deepEqual(await m.listMailboxAliases(db, "mbx_1"), []);
});

const mailbox = { id: "mbx_1", address: "me@example.com", name: "Me", userId: owner.id, signature: null, canSend: true, canManage: true, senderAddresses: [], catchAllHostnames: [], domainId: "dom_1", localPart: "me", useAllDomains: false };

test("the v2 aliases page lists each alias with its switch, and escapes the note", () => {
	const aliases = [
		{ id: "als_1", domainId: "dom_1", localPart: "shop", hostname: "example.com", label: `<b>"shop"</b>`, disabled: false, createdAt: new Date(0) },
		{ id: "als_2", domainId: "dom_1", localPart: "old", hostname: "example.com", label: null, disabled: true, createdAt: new Date(0) },
	];
	const out = String(m.renderAliasesMain({ mailboxes: [mailbox], mailbox, aliases, domains: [{ id: "dom_1", hostname: "example.com" }], newAliasId: "als_1" }));
	assert.match(out, /<main id="main" class="main" hx-history-elt>\s*<div class="page" data-page="aliases">/);
	assert.match(out, /action="\/v2\/aliases\/create"/);
	assert.ok(out.includes(`<span class="alias-note">&lt;b&gt;&quot;shop&quot;&lt;/b&gt;</span>`));
	assert.ok(!out.includes(`<b>"shop"</b>`));
	assert.match(out, /class="alias-row is-new" data-alias="als_1"/);
	assert.match(out, /class="alias-row is-off" data-alias="als_2"/);
	assert.match(out, /data-copy="shop@example.com"/);
	// The live alias offers "off" (disabled=1), the one that is off offers "on".
	const toggles = [...out.matchAll(/name="alias" value="(als_\d)">\s*<input type="hidden" name="disabled" value="(\d)">/g)].map((match) => [match[1], match[2]]);
	assert.deepEqual(toggles, [["als_1", "1"], ["als_2", "0"]]);
	assert.equal([...out.matchAll(/action="\/v2\/aliases\/delete"/g)].length, 2);
	// One domain: no picker, the domain rides along hidden.
	assert.match(out, /<input type="hidden" name="domainId" value="dom_1">/);
	assert.doesNotMatch(out, /<select/);
});

test("the page offers a domain picker and mailbox links only when there is a choice, and says so when there is nothing to manage", () => {
	const second = { ...mailbox, id: "mbx_2", address: "team@example.org" };
	const out = String(m.renderAliasesMain({
		mailboxes: [mailbox, second],
		mailbox: second,
		aliases: [],
		domains: [{ id: "dom_1", hostname: "example.com" }, { id: "dom_2", hostname: "example.org" }],
		newAliasId: null,
	}));
	assert.match(out, /<select id="alias-domain" name="domainId">/);
	assert.match(out, /<option value="dom_1" selected>example.com<\/option>/);
	assert.match(out, /class="alias-mailbox is-active" href="\/v2\/aliases\?mailbox=mbx_2" aria-current="page"/);
	assert.match(out, /No aliases yet\./);

	const none = String(m.renderAliasesMain({ mailboxes: [], mailbox: null, aliases: [], domains: [], newAliasId: null }));
	assert.doesNotMatch(none, /<form/);
	assert.match(none, /You don't manage a mailbox/);
});

test("the aliases address is an action path that actions may return to", () => {
	assert.deepEqual(m.parseV2Path("/v2/aliases"), { kind: "action", name: "aliases" });
	assert.equal(m.aliasesHref(), "/v2/aliases");
	assert.equal(m.aliasesHref("mbx_1", "als_9"), "/v2/aliases?mailbox=mbx_1&new=als_9");
	assert.equal(m.safeReturnPath(m.aliasesHref("mbx_1", "als_9")), "/v2/aliases?mailbox=mbx_1&new=als_9");
});

test("the sidebar links to Aliases only for someone who manages a mailbox", () => {
	const nav = { counts: { inbox: 2, spam: 0, drafts: 0, folders: new Map() }, folders: [], active: { view: "inbox", folderId: null, page: "aliases" } };
	const ctx = { mailboxes: [mailbox], selectedMailboxId: null, url: new URL("https://mail.test/v2/aliases"), vapidPublicKey: null };
	const out = String(m.renderNav(ctx, nav));
	assert.match(out, /<a class="nav-item subtle is-active" href="\/v2\/aliases" title="Aliases" aria-current="page">/);
	// On the aliases page no mail view is the current one.
	assert.equal([...out.matchAll(/aria-current="page"/g)].length, 1);
	const readOnly = String(m.renderNav({ ...ctx, mailboxes: [{ ...mailbox, canManage: false }] }, { ...nav, active: { view: "inbox", folderId: null } }));
	assert.doesNotMatch(readOnly, /\/v2\/aliases/);
	assert.match(readOnly, /href="\/v2\/inbox" title="Inbox" aria-current="page"/);
});
