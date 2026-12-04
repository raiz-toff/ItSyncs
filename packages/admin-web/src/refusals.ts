/** The words of `ui-admin` for what was refused, without the buttons that belong to its own pages. */
import type { StateText } from "@obsidockd/ui";
import { type PageProblem, pageProblemModel, refusalModel } from "./models.js";

const words = ({ what, safe, todo }: StateText): StateText => ({ what, safe, todo });

export const refusalWords = (reason: string): StateText => words(refusalModel(reason));

export const problemWords = (problem: PageProblem): StateText => words(pageProblemModel(problem));
