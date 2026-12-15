import type { DynamicToolExecution } from './tool-types.js';
export type ProxyTool = string;
/** Stored in the Guest's private credential slot and stable across resume. */
export interface ToolHomeRuntimeConfig { mode: 'home'; boxId: string; url: string; catalogToken?: string; bootstrapToken?: string;
  connector?: import('./cellbox-connector.mjs').BoxCredential }
/** Generic tools use their native HOME defaults when no path override is configured. */
export interface ToolAuthorization {
  tool: ProxyTool; args: string[]; home: string; path?: string; execution: DynamicToolExecution;
  /** Native CLI writes retain the mounted HOME owner's access to these roots. */
  credentialPaths?: string[];
}
/** Credential names come from dynamic Load hooks, never Secret IDs. */
export interface ToolPermission { tool: ProxyTool; enabled: boolean; credentials?: string[] }
export type ToolCatalogEntry =
  | { name: ProxyTool; kind: 'tool'; httpResource?: string }
  | { name: ProxyTool; kind: 'tool-with-credential'; credentials: string[]; defaultCredential?: string };
export interface ToolRole { id: string; name: string; permissions: ToolPermission[]; apiResources?: string[]; createdAt: string; updatedAt: string }
/** Omit apiResources on update to preserve the role's existing proxy grants. */
export interface ToolRoleInput { name: string; permissions: ToolPermission[]; apiResources?: string[]; expectedUpdatedAt?: string }
export interface RoleCatalog { roles: ToolRole[]; defaultRoleId: string; availableApiResources?: string[];
  nativeTools?: { name: string; enabled: boolean }[];
  /** Native grants and permission hooks remain authoritative for managed commands. */
  managedTools?: { name: string; enabled: boolean }[];
  httpTools?: { name: string; enabled: boolean }[] }
/** POST /proxy/_cocell/tools/{glab|hindsight|lark-cli|meegle}. The socket selects the Box and project.
 * POST .../{lark-cli|meegle}/run takes only args and returns CliGatewayResult.
 * Older OAuth paths and /run outside the rollout return 204 with X-CoCell-Tool: native.
 * POST .../{lark-cli|meegle}/lease streams heartbeats after the request headers.
 * The protected launcher sends a single completion byte when its child exits.
 * originHost only checks a Git checkout against the configured destination.
 * Returns JSON or the original bytes of GitLab raw files and job traces. */
export interface ManagedToolCommand { args: string[]; originHost?: string }
/** Both byte streams are standard base64, limited to 1 MiB combined before encoding. */
export interface CliGatewayResult { stdout: string; stderr: string; exitCode: number }
export interface ProjectRoleAssignment { roleId: string | null }
export interface ProjectRoleState extends ProjectRoleAssignment { permissions: ToolPermission[]; apiResources?: string[] }
