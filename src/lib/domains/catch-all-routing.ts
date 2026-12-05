import { cfRequest, getZone } from "@/lib/cloudflare-api";
import type { CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import { getEmailWorkerName } from "@/lib/cloudflare-api-utils";
import { isZoneApex } from "@/lib/domains/utils";

export async function getEmailRoutingCatchAll(
	env: CloudflareEnv,
	zoneId: string,
): Promise<CfEmailRoutingRule | null> {
	try {
		return await cfRequest<CfEmailRoutingRule>(
			env,
			`/zones/${zoneId}/email/routing/rules/catch_all`,
		);
	} catch {
		// A zone without Email Routing has no catch-all to read; treat it as absent.
		return null;
	}
}

/** Whether a zone's catch-all, as read from the API, hands every message to the Worker. */
export function catchAllRoutesToWorker(rule: CfEmailRoutingRule | null, workerName: string): boolean {
	if (!rule?.enabled) return false;
	if (!rule.matchers?.some((matcher) => matcher.type === "all")) return false;
	const actions = rule.actions ?? [];
	return actions.length > 0 && actions.every((action) => action.type === "worker" && !!action.value?.includes(workerName));
}

/**
 * Whether mail for any address at `hostname` already reaches the Worker through
 * the zone's catch-all, so the address needs no routing rule of its own.
 * Cloudflare's catch-all covers the zone's apex only: an address on a subdomain
 * always needs its literal rule. Anything that cannot be read answers false,
 * which costs a rule but never mail.
 */
export async function workerCatchAllCovers(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
): Promise<boolean> {
	if (zoneId === "manual") return false;
	try {
		const zone = await getZone(env, zoneId);
		if (!isZoneApex(hostname.toLowerCase(), zone.name.toLowerCase())) return false;
		return catchAllRoutesToWorker(await getEmailRoutingCatchAll(env, zoneId), getEmailWorkerName());
	} catch {
		return false;
	}
}

export async function ensureEmailRoutingCatchAllToWorker(
	env: CloudflareEnv,
	zoneId: string,
): Promise<CfEmailRoutingRule> {
	const workerName = getEmailWorkerName();
	return cfRequest<CfEmailRoutingRule>(
		env,
		`/zones/${zoneId}/email/routing/rules/catch_all`,
		{
			method: "PUT",
			body: JSON.stringify({
				actions: [{ type: "worker", value: [workerName] }],
				enabled: true,
				matchers: [{ type: "all" }],
				name: `Route all email to ${workerName}`,
			}),
		},
	);
}

/**
 * Put back a catch-all captured before `ensureEmailRoutingCatchAllToWorker`
 * overwrote it. The catch-all is a singleton per zone, so it cannot be deleted —
 * restoring means writing the previous rule back, or falling back to
 * Cloudflare's own default (a disabled drop) when the zone never had one.
 */
export async function restoreEmailRoutingCatchAll(
	env: CloudflareEnv,
	zoneId: string,
	previous: CfEmailRoutingRule | null,
): Promise<void> {
	const actions = previous?.actions?.length ? previous.actions : [{ type: "drop" as const }];
	const matchers = previous?.matchers?.length ? previous.matchers : [{ type: "all" as const }];
	await cfRequest<CfEmailRoutingRule>(
		env,
		`/zones/${zoneId}/email/routing/rules/catch_all`,
		{
			method: "PUT",
			body: JSON.stringify({
				actions,
				enabled: previous?.enabled ?? false,
				matchers,
				...(previous?.name ? { name: previous.name } : {}),
			}),
		},
	);
}
