/** What Obsidian's directory refuses in a manifest, each as one sentence. */
export function manifestProblems(manifest: Record<string, unknown>): string[];
export function releaseFiles(options?: { release?: boolean }): Promise<{
  version: string;
  files: Record<string, string>;
}>;
