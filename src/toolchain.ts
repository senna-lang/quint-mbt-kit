// Child processes. Quint itself runs through npx with the exact version from the
// config, so npm provides the pinning and the cache.

import { spawn } from "node:child_process";

export interface Exit {
  readonly code: number;
  readonly output: string;
}

/** Arguments that make npx run Quint `version`, followed by `args`. */
export function quintCommand(version: string, args: readonly string[]): [string, string[]] {
  return ["npx", ["--yes", `@informalsystems/quint@${version}`, ...args]];
}

/** Runs a command and collects stdout and stderr, interleaved. */
export function capture(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<Exit> {
  const { promise, resolve, reject } = Promise.withResolvers<Exit>();
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: env ?? process.env });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (b: Buffer) => chunks.push(b));
  child.stderr.on("data", (b: Buffer) => chunks.push(b));
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8") }));
  return promise;
}

/** Runs without capturing output. Signal termination has no exit code. */
export function runExitCode(
  command: string,
  args: readonly string[],
  stdio: "inherit" | "ignore",
  env?: NodeJS.ProcessEnv,
): Promise<number | null> {
  const { promise, resolve, reject } = Promise.withResolvers<number | null>();
  const child = spawn(command, args, { stdio, env: env ?? process.env });
  child.on("error", reject);
  child.on("close", (code) => resolve(code));
  return promise;
}
