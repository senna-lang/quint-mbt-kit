// The documentation shipped with the package (docs/*.md), so a coding agent reads
// the version it runs instead of searching the web. Each file starts with YAML
// front matter holding a `description` written like an Agent Skill's: what the
// document covers and when to read it.

import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { UsageError } from "./config.ts";

/** docs/ beside src/ when run from source, beside dist/ when installed. */
const DOCS = fileURLToPath(new URL("../docs/", import.meta.url));

export const AGENT_HINT =
  "If you are a coding agent, run `quint-mbt-kit docs list` to list the documentation and " +
  "`quint-mbt-kit docs show <name>` to read it before setting up, running or troubleshooting quint-mbt-kit.";

interface Doc {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

async function load(): Promise<Doc[]> {
  const files = (await readdir(DOCS)).filter((f) => f.endsWith(".md")).sort();
  const docs: Doc[] = [];
  for (const file of files) {
    const text = await readFile(DOCS + file, "utf8");
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    const description = m && /^description: (.*)$/m.exec(m[1]!)?.[1];
    if (!m || !description) throw new Error(`docs/${file} has no description in its front matter`);
    docs.push({ name: file.slice(0, -".md".length), description, body: text.slice(m[0].length).trimStart() });
  }
  return docs;
}

/** `docs list`: names and descriptions as JSON. */
export async function list(): Promise<string> {
  const results = (await load()).map(({ name, description }) => ({ name, description }));
  return JSON.stringify({ results, help: "Run `quint-mbt-kit docs show <name>` to read a document." }, null, 2);
}

/** `docs show <name>`: the document's body. */
export async function show(name: string): Promise<string> {
  const docs = await load();
  const doc = docs.find((d) => d.name === name);
  if (!doc) throw new UsageError(`no document ${name}; known: ${docs.map((d) => d.name).join(", ")}`);
  return doc.body;
}
