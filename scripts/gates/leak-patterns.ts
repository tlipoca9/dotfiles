/**
 * Single source of truth for Gate 4 (Public Leak Gate) patterns.
 *
 * This file is the ONLY non-`.age` file excluded from Gate 4's text scan
 * because it declares the banned patterns directly. Keep it strictly limited
 * to pattern declarations with zero unrelated logic.
 */

export const LEAK_PATTERN_FILE_REL = "scripts/gates/leak-patterns.ts";

export interface LeakPattern {
	readonly id: string;
	readonly description: string;
	readonly regex: RegExp;
}

/**
 * Consumer bundle IDs that legitimately appear in public macOS docs/skills
 * and must not trigger corporate-domain checks.
 */
export const ALLOWLISTED_PUBLIC_IDENTIFIERS: readonly string[] = [
	"com.tencent.xinWeChat",
];

/**
 * Corporate domains, internal IPs, internal hostnames, internal product/tool
 * identifiers, and private key headers prohibited outside `.age` ciphertexts.
 */
export const BANNED_LEAK_PATTERNS: readonly LeakPattern[] = [
	{
		id: "corporate-domain",
		description: "Internal woa.com domain",
		regex: /woa\.com/i,
	},
	{
		id: "internal-ip-range",
		description: "Internal 21.146.* IP range",
		regex: /(?:^|[^0-9])21\.146\./,
	},
	{
		id: "internal-gateway-host",
		description: "Internal mcpgw.knot.* host",
		regex: /mcpgw\.knot\./i,
	},
	{
		id: "cloud-console-host",
		description: "Cloud console corporate endpoint",
		regex: /console\.cloud\.tencent\.com/i,
	},
	{
		id: "cloud-capi-host",
		description: "Cloud CAPI corporate endpoint",
		regex: /capi\.cloud\.tencent\.com/i,
	},
	{
		id: "corporate-root-domain",
		description: "Corporate tencent.com domain",
		regex: /(?:^|[^a-z0-9.])tencent\.com(?:[^a-z0-9]|$)/i,
	},
	{
		id: "internal-cloud-identifier",
		description: "Internal tencentcloud identifier",
		regex: /tencentcloud/i,
	},
	{
		id: "retired-query-tool",
		description: "Retired internal ags-query tool identifier",
		regex: /ags-query/i,
	},
	{
		id: "internal-data-query-tool",
		description: "Internal ags-data-query identifier",
		regex: /ags-data-query/i,
	},
	{
		id: "internal-compute-service",
		description: "Internal sandhub identifier",
		regex: /sandhub/i,
	},
	{
		id: "internal-sandbox-service",
		description: "Internal sandstorm identifier",
		regex: /sandstorm/i,
	},
	{
		id: "internal-observability-service",
		description: "Internal zhiyan identifier",
		regex: /zhiyan/i,
	},
	{
		id: "internal-security-service",
		description: "Internal yundun identifier",
		regex: /yundun/i,
	},
	{
		id: "internal-token-file",
		description: "Internal taihu token identifier",
		regex: /taihu/i,
	},
	{
		id: "internal-docs-token",
		description: "Internal ags-docs identifier",
		regex: /ags-docs/i,
	},
	{
		id: "internal-wiki-service",
		description: "Internal iWiki identifier",
		regex: /iwiki/i,
	},
	{
		id: "internal-tracker-mcp",
		description: "Internal tapd_mcp_http identifier",
		regex: /tapd_mcp_http/i,
	},
	{
		id: "internal-git-service",
		description: "Internal gongfeng identifier",
		regex: /gongfeng/i,
	},
	{
		id: "internal-mcphub-token",
		description: "Internal mcphub_ token or tool identifier",
		regex: /mcphub_[A-Za-z0-9_-]+/i,
	},
	{
		id: "age-private-key",
		description: "age secret identity literal",
		regex: /AGE-SECRET-KEY-/,
	},
	{
		id: "pem-private-key",
		description: "PEM / OpenSSH private key header",
		regex: /BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY/,
	},
	{
		id: "firecrawl-api-key",
		description: "Firecrawl API key literal",
		regex: /\bfc-[0-9a-f]{24,}\b/i,
	},
	{
		id: "github-pat",
		description: "GitHub personal access token literal",
		regex: /\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
	},
];

/**
 * Matches `Bearer <token>` literals for non-placeholder token validation.
 */
export const BEARER_LITERAL_REGEX = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi;

/**
 * Known real token prefixes that are always flagged after `Bearer `, regardless
 * of total length.
 */
export const KNOWN_SECRET_TOKEN_PREFIX_REGEX =
	/^(?:eyJ|gh[pous]_|github_pat_|sk-|fc-|mcphub_|ol_api_|xox[bp]-|AIza|AKIA)/;

/**
 * Explicit synthetic placeholder literals permitted in unit tests/docs.
 */
export const SYNTHETIC_BEARER_PLACEHOLDER_REGEX =
	/^(?:tok_(?:cli|docs|example|test|dummy)_secret_\d+|super_secret_never_print_me|(?:example|dummy|fake|test|mock|placeholder|redacted)[_-]token(?:[_-][a-z0-9]+)?)$/i;

export const BEARER_OPAQUE_MIN_LENGTH = 16;
