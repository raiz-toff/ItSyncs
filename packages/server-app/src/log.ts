/**
 * Structured logs: one JSON object for each line.
 *
 * A line holds a message code and the fields below, and nothing else. There is no free-text field,
 * so a token, a pairing code, a note or a path cannot reach a log by accident. An error is named by
 * its class and its stack frames. Its message is left out, because a message may quote content.
 */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogFields {
  readonly request?: string;
  readonly route?: string;
  readonly status?: number;
  /** The answer's kind, a rejection code, or an edge refusal code. */
  readonly result?: string;
  readonly outcomes?: Readonly<Record<string, number>>;
  readonly ms?: number;
  readonly vault?: string;
  readonly device?: string;
  /** Who asked, on the lines about the admin's account alone. */
  readonly address?: string;
  readonly alert?: string;
  readonly port?: number;
  readonly count?: number;
  readonly files?: number;
  readonly revisions?: number;
  readonly bytes?: number;
  readonly pending?: number;
  readonly findings?: number;
  readonly holds?: number;
  readonly effect?: string;
  readonly error?: string;
  readonly frames?: readonly string[];
}

export type LogSink = (line: string) => void;

export class Logger {
  readonly #limit: number;
  readonly #sink: LogSink;
  readonly #nowMs: () => number;

  constructor(
    level: LogLevel,
    sink: LogSink = (line) => void process.stdout.write(line),
    nowMs: () => number = Date.now,
  ) {
    this.#limit = LOG_LEVELS.indexOf(level);
    this.#sink = sink;
    this.#nowMs = nowMs;
  }

  error(code: string, fields: LogFields = {}): void {
    this.#write("error", code, fields);
  }

  warn(code: string, fields: LogFields = {}): void {
    this.#write("warn", code, fields);
  }

  info(code: string, fields: LogFields = {}): void {
    this.#write("info", code, fields);
  }

  debug(code: string, fields: LogFields = {}): void {
    this.#write("debug", code, fields);
  }

  /**
   * The one secret that is ever logged, as Principle IX wants it. It makes the first admin, works for
   * 30 minutes and dies with the first admin. It is printed at every level.
   */
  setupCode(setupCode: string): void {
    this.#line("warn", "setup-code", { setupCode });
  }

  #write(level: LogLevel, code: string, fields: LogFields): void {
    if (LOG_LEVELS.indexOf(level) > this.#limit) return;
    this.#line(level, code, fields);
  }

  #line(level: LogLevel, code: string, fields: object): void {
    const time = new Date(this.#nowMs()).toISOString();
    this.#sink(`${JSON.stringify({ time, level, code, ...fields })}\n`);
  }
}

/** The class and stack frames of an error, without its message. */
export function errorFields(cause: unknown): Pick<LogFields, "error" | "frames"> {
  if (!(cause instanceof Error)) return { error: typeof cause };
  const frames = (cause.stack ?? "")
    .split("\n")
    // A message may hold a line that looks like a frame, so only the shape of a real one is kept.
    .filter((line) => /^ {4}at .*(?::\d+:\d+\)?|\(<anonymous>\))$/.test(line))
    .slice(0, 12)
    .map((line) => line.trim());
  return { error: cause.constructor.name, frames };
}
