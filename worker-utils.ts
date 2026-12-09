import type { InboundQueueMessage } from "./src/lib/email/inbound";
import type { WebhookRetryMessage } from "./src/lib/email/webhooks";
import type { PushQueueMessage } from "./src/lib/push/types";
import { deadLetterInboundMail } from "./src/lib/email/dead-letter";

export function isInboundQueueMessage(payload: unknown): payload is InboundQueueMessage {
	return (
		typeof payload === "object" &&
		payload !== null &&
		"rawR2Key" in payload &&
		"from" in payload &&
		"to" in payload
	);
}

export function isWebhookRetryMessage(payload: unknown): payload is WebhookRetryMessage {
	return (
		typeof payload === "object" &&
		payload !== null &&
		(payload as { kind?: unknown }).kind === "webhook.retry" &&
		typeof (payload as { deliveryId?: unknown }).deliveryId === "string"
	);
}

export function isPushMessage(payload: unknown): payload is PushQueueMessage {
	if (typeof payload !== "object" || payload === null) return false;
	const message = payload as Partial<PushQueueMessage>;
	return (
		message.kind === "push.notify" &&
		typeof message.userId === "string" &&
		typeof message.notification === "object" &&
		message.notification !== null &&
		typeof message.notification.messageId === "string"
	);
}

/**
 * Paths `handleJmapRequest` owns, which `worker.ts` serves before Next. The
 * handler answers an OPTIONS request with an open CORS preflight whatever
 * its path, so it must only ever see these.
 */
export function isJmapPath(pathname: string): boolean {
	return pathname === "/.well-known/jmap" || pathname === "/jmap" || pathname.startsWith("/jmap/");
}

/**
 * Next adds the app's security headers (`headers()` in next.config.ts) to
 * every response it serves. A response `worker.ts` answers itself gets them
 * here instead, without replacing any header the response already set, such
 * as a blob download's sandboxing Content-Security-Policy. The copy also has
 * mutable headers, which `Response.redirect()` does not.
 */
export function withDefaultHeaders(response: Response, defaults: Array<{ key: string; value: string }>): Response {
	const headers = new Headers(response.headers);
	for (const { key, value } of defaults) {
		if (!headers.has(key)) headers.set(key, value);
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Must match `max_retries` on the mailflare-inbound consumer in wrangler.jsonc. */
export const INBOUND_MAX_RETRIES = 12;

/** 10 s doubling to a 1 h cap, so the twelve retries span about four hours. */
export function inboundRetryDelaySeconds(attempts: number): number {
	return Math.min(10 * 2 ** Math.max(0, attempts - 1), 3600);
}

/** True when the queue gives the message up if this attempt fails too (`attempts` counts from 1). */
export function isFinalInboundAttempt(attempts: number): boolean {
	return attempts > INBOUND_MAX_RETRIES;
}

type FailedInboundMessage = { attempts: number; body: InboundQueueMessage; ack(): void; retry(options: { delaySeconds: number }): void };

/**
 * Queue handler step for an inbound message whose processing threw. It is retried with a growing delay,
 * which is safe because `processInboundMessage` skips a `rawR2Key` it has already stored. On the final
 * attempt the raw mail is copied to `dead/` with the envelope and the error, and the message is acked.
 * If that copy fails too, the message is left to the queue, which moves it to the dead-letter queue.
 */
export async function settleInboundFailure(msg: FailedInboundMessage, env: Pick<CloudflareEnv, "BUCKET">, error: unknown): Promise<void> {
	const retry = () => msg.retry({ delaySeconds: inboundRetryDelaySeconds(msg.attempts) });
	if (!isFinalInboundAttempt(msg.attempts)) return retry();
	try {
		const key = await deadLetterInboundMail(env, msg.body, error);
		if (!key) throw new Error("The original email is missing from storage");
		console.error("Inbound mail dead-lettered", { rawR2Key: msg.body.rawR2Key, deadKey: key, recipient: msg.body.to });
		msg.ack();
	} catch (deadError) {
		console.error("Inbound dead-letter copy failed; leaving the job to the dead-letter queue", { rawR2Key: msg.body.rawR2Key, error: deadError });
		retry();
	}
}
