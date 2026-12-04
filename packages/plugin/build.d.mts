/** The one build-time switch between the release behaviour (true) and the test-vault guard. */
export const RELEASE_BEHAVIOUR: boolean;
/** The command-line argument that makes the test build. */
export const TEST_BUILD_FLAG: string;
export function bundlePlugin(options?: {
  minify?: boolean;
  /** Overrides `RELEASE_BEHAVIOUR`, for the tests of both behaviours. */
  release?: boolean;
}): Promise<{ code: string }>;
