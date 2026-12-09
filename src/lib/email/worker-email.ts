import { getAccountForwardingDestination, MAILFLARE_FORWARDED_HEADER } from "@/lib/email/account-forwarding";
import { storeRawToR2, type InboundQueueMessage } from "@/lib/email/inbound";
import { forwardMessage, resolveIncomingMail } from "@/lib/email/incoming";

/** The lookups and the store, replaceable so a test can make one fail without a database or a bucket. */
export type WorkerEmailSteps = {
	resolveIncomingMail: typeof resolveIncomingMail;
	getAccountForwardingDestination: typeof getAccountForwardingDestination;
	storeRawToR2: typeof storeRawToR2;
};

const defaultSteps: WorkerEmailSteps = { resolveIncomingMail, getAccountForwardingDestination, storeRawToR2 };

/**
 * The Worker's `email` handler. Only a routing rule rejects: `setReject` answers the sending server with a
 * permanent 5xx, so the sender gets a bounce and the mail is gone. Anything that fails here instead (the
 * database, the bucket, the queue) is thrown, which Cloudflare answers with a temporary 4xx, and the sending
 * server tries again later.
 */
export async function handleWorkerEmail(message: ForwardableEmailMessage, env: CloudflareEnv, steps: WorkerEmailSteps = defaultSteps): Promise<void> {
	try {
		// Domain routing rules are resolved here rather than in the queue because reject and
		// forward can only be actioned on the live ForwardableEmailMessage.
		const decision = await steps.resolveIncomingMail(env, message.from, message.to);

		if (decision?.action === "reject") {
			message.setReject(decision.rejectReason ?? "Message rejected by routing rule");
			return;
		}

		if (decision?.action === "forward" && decision.forwardTo) {
			const forwarded = await forwardMessage(message, decision.forwardTo);
			// A forward rule drops the message unless it was explicitly asked to keep a copy.
			// If the forward itself failed we still store it, so mail is never silently lost.
			if (forwarded && !decision.keepCopy) return;
		}

		if (message.headers.get(MAILFLARE_FORWARDED_HEADER) !== "1") {
			const forwardingDestination = await steps.getAccountForwardingDestination(env, message.to);
			if (forwardingDestination) {
				await forwardMessage(message, forwardingDestination);
			}
		}
		const rawR2Key = await steps.storeRawToR2(env, message.from, message.to, message.raw);
		const payload: InboundQueueMessage = {
			from: message.from,
			to: message.to,
			rawR2Key,
			headers: Object.fromEntries(message.headers),
		};
		await env.INBOUND_QUEUE.send(payload);
	} catch (err) {
		console.error("Inbound enqueue failed", err);
		// Not setReject: that bounces for good. A thrown error is a temporary failure, so the sender retries.
		throw err;
	}
}
