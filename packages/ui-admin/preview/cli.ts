import { writePreview } from "./build.js";

process.stdout.write(`${writePreview().join("\n")}\n`);
