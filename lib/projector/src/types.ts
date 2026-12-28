export const CLIENT_IDS = [
	"antigravity",
	"cursor",
	"codex",
	"pi-cli",
	"pi-roam",
	"paseo-mcp",
] as const;

export type ClientId = (typeof CLIENT_IDS)[number];

export type HttpAuth =
	| "none"
	| {
			readonly kind: "bearer";
			readonly tokenFile: string;
	  };

export interface StdioServerSpec {
	readonly kind: "stdio";
	readonly command: string;
	readonly args?: readonly string[];
	readonly requiresAgeKey?: boolean;
	readonly clients?: readonly ClientId[];
	readonly antigravityEagerTools?: readonly string[];
	readonly codexEnabledTools?: readonly string[];
	readonly codexDisabledTools?: readonly string[];
	readonly piCliTimeoutSec?: number;
}

export interface HttpServerSpec {
	readonly kind: "http";
	readonly url: string;
	readonly auth: HttpAuth;
	readonly clients?: readonly ClientId[];
	readonly codexEnabledTools?: readonly string[];
	readonly codexDisabledTools?: readonly string[];
	readonly piCliTimeoutSec?: number;
}

export type ServerSpec = StdioServerSpec | HttpServerSpec;

export interface MergedCatalog {
	readonly servers: Readonly<Record<string, ServerSpec>>;
	readonly retired: readonly string[];
}

export interface ProjectMcpOptions {
	readonly client: ClientId;
	readonly existingText: string;
	readonly catalog: MergedCatalog;
	readonly tokens: Readonly<Record<string, string>>;
	readonly hasAgeKey: boolean;
	readonly homeDir: string;
	readonly codexPathEnv?: string;
}

export interface ProjectPiSettingsOptions {
	readonly existingText: string;
	readonly homeDir: string;
	readonly pathExists?: (targetPath: string) => boolean;
}

export interface McpProjectorPayload {
	readonly homeDir: string;
	readonly hasAgeKey: boolean;
	readonly work: boolean;
	readonly personalCatalog: unknown;
	readonly workCatalog?: unknown;
	readonly tokens?: unknown;
}
