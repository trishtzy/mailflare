// @ts-ignore — generated at build time
import { default as nextHandler } from "./.open-next/worker.js";
import { processInboundMessage } from "./src/lib/email/inbound";
import { handleWorkerEmail } from "./src/lib/email/worker-email";
import { processOutboundQueue, type OutboundQueueMessage } from "./src/lib/email/send";
import { isInboundQueueMessage, isJmapPath, isPushMessage, isWebhookRetryMessage, withDefaultHeaders } from "./worker-utils";
import { processWebhookRetry, type WebhookRetryMessage } from "./src/lib/email/webhooks";
import { processPushMessage } from "./src/lib/push/delivery";
import { getUserFromSession } from "./src/lib/auth/session";
import { getSessionTokenFromRequest } from "./src/lib/realtime/utils";
import { runScheduledDatabaseBackup } from "./src/lib/backups/runner";
import { handleJmapRequest } from "./src/lib/jmap/handler";
import { corsHeaders } from "./src/lib/jmap/errors";
import { getSecurityHeaders } from "./src/lib/security/headers";
import { settleInboundFailure } from "./worker-utils";
export { RealtimeHub } from "./src/lib/realtime/hub";

export default {
	async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
		const url = new URL(request.url);
		if (url.pathname === "/api/realtime") {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected WebSocket upgrade", { status: 426 });
			}

			const user = await getUserFromSession(env, getSessionTokenFromRequest(request));
			if (!user || user.disabled) {
				return new Response("Unauthorized", { status: 401 });
			}

			const hub = env.REALTIME.getByName(user.id);
			return hub.fetch(new Request("https://mailflare-realtime/connect", request));
		}

		// JMAP is framework-free, so it is answered here without starting Next. The Next routes
		// under src/app/jmap stay for the Node runtime, which never passes through this file.
		if (isJmapPath(url.pathname)) {
			const response = await handleJmapRequest(request, env).catch((error: unknown) => {
				console.error("JMAP request failed", error);
				return new Response(JSON.stringify({ error: "Internal server error" }), {
					status: 500,
					headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() },
				});
			});
			if (response) return withDefaultHeaders(response, getSecurityHeaders());
		}

		return nextHandler.fetch(request, env, ctx);
	},

	async email(message: ForwardableEmailMessage, env: CloudflareEnv) {
		await handleWorkerEmail(message, env);
	},

	async queue(batch: MessageBatch, env: CloudflareEnv): Promise<void> {
		for (const msg of batch.messages) {
			try {
				if (isInboundQueueMessage(msg.body)) {
					await processInboundMessage(env, msg.body);
				} else if (isWebhookRetryMessage(msg.body)) {
					await processWebhookRetry(env, msg.body as WebhookRetryMessage);
				} else if (isPushMessage(msg.body)) {
					// Retries are re-enqueued per subscription inside, so other devices are not notified twice.
					await processPushMessage(env, msg.body);
				} else {
					await processOutboundQueue(env, msg.body as OutboundQueueMessage);
				}
				msg.ack();
			} catch (err) {
				console.error("Queue processing failed", err);
				// Inbound mail backs off over hours and leaves a marked copy when it runs out of retries.
				if (isInboundQueueMessage(msg.body)) await settleInboundFailure({ attempts: msg.attempts, body: msg.body, ack: () => msg.ack(), retry: (options) => msg.retry(options) }, env, err);
				else msg.retry({ delaySeconds: 10 });
			}
		}
	},

	async scheduled(controller: ScheduledController, env: CloudflareEnv, ctx: ExecutionContext) {
		// Awaited as well as handed to waitUntil: the backup reads the database page by page, and a handler that is
		// still running is never given less time than one that has returned.
		const backup = runScheduledDatabaseBackup(env, new Date(controller.scheduledTime));
		ctx.waitUntil(backup);
		await backup;
	},
} satisfies ExportedHandler<CloudflareEnv>;
