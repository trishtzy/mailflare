import type { MailboxAliasDomain, MailboxAliasRow } from "@/lib/mailboxes/aliases-types";
import { ALIAS_LABEL_MAX } from "@/lib/mailboxes/aliases-utils";
import { cx, html, type Html } from "../html";
import { icon } from "../icons";
import type { V2Mailbox } from "../types";

export const ALIASES_PATH = "/v2/aliases";

/** The aliases page of one mailbox; `newAliasId` marks the alias just made. */
export function aliasesHref(mailboxId?: string | null, newAliasId?: string | null): string {
	const search = new URLSearchParams();
	if (mailboxId) search.set("mailbox", mailboxId);
	if (newAliasId) search.set("new", newAliasId);
	const value = search.toString();
	return value ? `${ALIASES_PATH}?${value}` : ALIASES_PATH;
}

export type AliasesPageInput = {
	/** Mailboxes the viewer may manage; aliases belong to exactly one. */
	mailboxes: V2Mailbox[];
	mailbox: V2Mailbox | null;
	aliases: MailboxAliasRow[];
	domains: MailboxAliasDomain[];
	newAliasId: string | null;
};

function renderAlias(alias: MailboxAliasRow, mailbox: V2Mailbox, isNew: boolean): Html {
	const address = `${alias.localPart}@${alias.hostname}`;
	const hidden = html`<input type="hidden" name="mailbox" value="${mailbox.id}"><input type="hidden" name="alias" value="${alias.id}">`;
	return html`<li class="${cx("alias-row", alias.disabled && "is-off", isNew && "is-new")}" data-alias="${alias.id}">
		<div class="alias-main">
			<span class="alias-address">${address}</span>
			${alias.label ? html`<span class="alias-note">${alias.label}</span>` : ""}
			${alias.disabled ? html`<span class="alias-state">Off. Mail sent here is refused.</span>` : isNew ? html`<span class="alias-state">New. Ready to receive mail.</span>` : ""}
			<details class="alias-edit">
				<summary>${alias.label ? "Edit note" : "Add a note"}</summary>
				<form method="post" action="/v2/aliases/update" class="alias-edit-form">
					${hidden}
					<input type="text" name="label" value="${alias.label ?? ""}" maxlength="${ALIAS_LABEL_MAX}" aria-label="${`Note for ${address}`}" placeholder="Where you used this address" autocomplete="off">
					<button type="submit" class="button">Save</button>
				</form>
			</details>
		</div>
		<div class="alias-actions">
			<button type="button" class="icon-button" data-copy="${address}" title="Copy address" aria-label="${`Copy ${address}`}">${icon("copy")}</button>
			<form method="post" action="/v2/aliases/update" class="inline-form">
				${hidden}
				<input type="hidden" name="disabled" value="${alias.disabled ? "0" : "1"}">
				<button type="submit" class="button alias-toggle" aria-label="${`${alias.disabled ? "Turn on" : "Turn off"} ${address}`}">${alias.disabled ? "Turn on" : "Turn off"}</button>
			</form>
			<form method="post" action="/v2/aliases/delete" class="inline-form" hx-confirm="${`Delete ${address}? Mail sent to it will stop arriving, and the address can be taken again.`}">
				${hidden}
				<button type="submit" class="icon-button alias-delete" title="Delete alias" aria-label="${`Delete ${address}`}">${icon("trash")}</button>
			</form>
		</div>
	</li>`;
}

export function renderAliasesMain(input: AliasesPageInput): Html {
	const { mailbox } = input;
	const toolbar = html`<div class="toolbar">
			<div class="tb-group">
				<a class="icon-button" href="${aliasesHref(mailbox?.id)}" title="Refresh" aria-label="Refresh">${icon("refresh")}</a>
				<span class="tb-title">Aliases</span>
			</div>
		</div>`;
	if (!mailbox) {
		return html`<main id="main" class="main" hx-history-elt>
	<div class="page" data-page="aliases">
		${toolbar}
		<div class="empty">${icon("at-sign", "icon empty-icon")}<p>You don't manage a mailbox, so there are no aliases to set up here.</p></div>
	</div>
</main>`;
	}
	const domain = input.domains.find((item) => item.id === mailbox.domainId) ?? input.domains[0];
	return html`<main id="main" class="main" hx-history-elt>
	<div class="page" data-page="aliases">
		${toolbar}
		<div class="aliases">
			${input.mailboxes.length > 1
				? html`<nav class="alias-mailboxes" aria-label="Mailbox">${input.mailboxes.map((item) => html`<a class="${cx("alias-mailbox", item.id === mailbox.id && "is-active")}" href="${aliasesHref(item.id)}" ${item.id === mailbox.id ? html`aria-current="page"` : ""}>${item.address}</a>`)}</nav>`
				: ""}
			<p class="aliases-intro">Extra addresses that deliver to <strong>${mailbox.address}</strong>. Hand a different one to each site or person, and turn it off if it starts bringing mail you don't want. You can send from any alias that is on.</p>
			${domain
				? html`<form method="post" action="/v2/aliases/create" class="alias-new">
				<input type="hidden" name="mailbox" value="${mailbox.id}">
				<div class="alias-new-address">
					<label class="sr-only" for="alias-local">Alias name</label>
					<input id="alias-local" type="text" name="localPart" maxlength="64" pattern="[A-Za-z0-9._%+\\-]*" placeholder="Name, or empty for random" autocomplete="off" autocapitalize="none" spellcheck="false">
					<span class="alias-at" aria-hidden="true">@</span>
					${input.domains.length > 1
						? html`<label class="sr-only" for="alias-domain">Domain</label><select id="alias-domain" name="domainId">${input.domains.map((item) => html`<option value="${item.id}" ${item.id === domain.id ? "selected" : ""}>${item.hostname}</option>`)}</select>`
						: html`<input type="hidden" name="domainId" value="${domain.id}"><span class="alias-domain">${domain.hostname}</span>`}
				</div>
				<label class="sr-only" for="alias-label">Note</label>
				<input id="alias-label" type="text" name="label" maxlength="${ALIAS_LABEL_MAX}" placeholder="Note (optional): where you'll use it" autocomplete="off">
				<button type="submit" class="button button-primary">${icon("plus")}Create alias</button>
			</form>`
				: html`<p class="aliases-intro">This mailbox's domain isn't active yet, so aliases can't be added.</p>`}
			${input.aliases.length
				? html`<ul class="alias-list" role="list">${input.aliases.map((alias) => renderAlias(alias, mailbox, alias.id === input.newAliasId))}</ul>`
				: html`<div class="empty alias-empty">${icon("at-sign", "icon empty-icon")}<p>No aliases yet.</p></div>`}
		</div>
	</div>
</main>`;
}
