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
  httpTools?: { name: string; enabled: boolean }[] }
export interface ProjectRoleAssignment { roleId: string | null }
export interface ProjectRoleState extends ProjectRoleAssignment { permissions: ToolPermission[]; apiResources?: string[] }
