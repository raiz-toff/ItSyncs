/**
 * The small script in the head of the page. It puts the chosen look on the page before anything is
 * drawn, so a page never flashes in other colours.
 */
import { applyStored } from "./appearance.js";

applyStored();
