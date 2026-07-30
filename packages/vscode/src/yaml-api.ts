import * as vscode from 'vscode';

/**
 * The slice of `redhat.vscode-yaml`'s exported API we use.
 *
 * `requestSchema` is called with a document URI and must answer **synchronously** — the language
 * client uses the return value directly, so a Promise would be pushed into the schema URI array as
 * an object and silently break resolution. `requestSchemaContent` is awaited and may be async.
 */
export interface YamlExtensionApi {
  registerContributor(
    scheme: string,
    requestSchema: (resourceUri: string) => string | undefined,
    requestSchemaContent: (schemaUri: string) => string | Promise<string>,
    label?: string,
  ): boolean;
}

export const YAML_EXTENSION_ID = 'redhat.vscode-yaml';

/**
 * `extensionDependencies` in package.json guarantees the YAML extension is installed and activated
 * before us, so this only fails when the user has explicitly disabled it in the workspace.
 */
export async function acquireYamlApi(): Promise<YamlExtensionApi | undefined> {
  const extension = vscode.extensions.getExtension<YamlExtensionApi>(YAML_EXTENSION_ID);
  if (!extension) return undefined;

  const api = extension.isActive ? extension.exports : await extension.activate();
  return typeof api?.registerContributor === 'function' ? api : undefined;
}
