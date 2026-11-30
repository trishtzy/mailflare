import { getSecurityHeaders } from "@/lib/security/headers";

/**
 * The policy every /v2 response carries. Scripts come only from this origin,
 * which is what keeps HTML in the contenteditable composer inert and email
 * bodies (srcdoc frames, which inherit this policy) without script.
 */
const DIRECTIVES = [
	"default-src 'self'",
	"script-src 'self'",
	// Email bodies render in srcdoc frames, which inherit this policy; they need
	// their inline styles and remote images.
	"style-src 'self' 'unsafe-inline'",
	"img-src * data: blob:",
	"font-src * data:",
	"media-src * data: blob:",
	"connect-src 'self' ws: wss:",
	// The attachment viewer frames PDFs served by /api/messages/…/attachments.
	"frame-src 'self'",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
];

export const V2_CSP = [...DIRECTIVES, "frame-ancestors 'none'"].join("; ");

/**
 * The same policy for a <meta> tag in the page, so a copy the service worker
 * serves from its cache (stored without response headers) is still covered.
 * A meta policy cannot carry frame-ancestors.
 */
export const V2_META_CSP = DIRECTIVES.join("; ");

const OWN_HEADERS: Record<string, string> = {
	"Content-Security-Policy": V2_CSP,
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "same-origin",
};

/**
 * Sets the security headers of a /v2 response: the site-wide ones, with the
 * policy, framing and referrer rules replaced by v2's stricter ones. The
 * site-wide rule in next.config.ts leaves /v2 out (GLOBAL_HEADERS_SOURCE), so
 * this is the only place they come from.
 */
export function applyV2SecurityHeaders(headers: Headers): Headers {
	for (const { key, value } of getSecurityHeaders()) headers.set(key, OWN_HEADERS[key] ?? value);
	return headers;
}
