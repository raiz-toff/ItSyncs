/** The models of `ui-admin` this page draws. Their views are for another page and are not used here. */
import type { pageProblemModel } from "@obsidockd/ui-admin";

export { pageProblemModel, refusalModel } from "@obsidockd/ui-admin";
export type PageProblem = Parameters<typeof pageProblemModel>[0];
