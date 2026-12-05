export type MailboxAliasRow = {
	id: string;
	domainId: string;
	localPart: string;
	hostname: string;
	label: string | null;
	disabled: boolean;
	createdAt: Date;
};

export type MailboxAliasDomain = {
	id: string;
	hostname: string;
};

export type CreateMailboxAliasInput = {
	domainId: string;
	/** Empty or absent: the server makes up a random address. */
	localPart?: string | null;
	label?: string | null;
};

export type UpdateMailboxAliasInput = {
	label?: string | null;
	disabled?: boolean;
};
