// process, Buffer, require, globalThis and eval are only words in this comment.
import leftPad from "left-pad";
import { helper } from "./helper.js";

const text = "process.env and require('fs') inside a string";
const template = `window ${helper()} self`;
declare type Shape = { readonly x: number };
interface Open { y: string }
export const value: Shape & Open = { x: leftPad(text, 1).length + template.length, y: "eval" };
