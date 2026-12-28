import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backend = fileURLToPath(new URL("../", import.meta.url));
const config = path.join(backend, "config");
const staging = await fs.mkdtemp(path.join(backend, ".feeds-"));
const directory = path.join(staging, "blocklists");
const manifest = path.join(directory, "sources.json");
const hosts = new Set(["raw.githubusercontent.com", "phishing.army"]);

// Stage and validate the entire snapshot before replacing the last working set.
try {
  await fs.cp(config, staging, { recursive: true });
  const data = JSON.parse(await fs.readFile(manifest, "utf8"));
  for (const source of data.sources) {
    const url = new URL(source.sourceUrl);
    if (!hosts.has(url.hostname) || url.protocol !== "https:" || !/^[\w.-]+\.txt$/.test(source.file)) {
      throw new Error("Invalid feed source");
    }
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(45_000) });
    if (!response.ok || !response.body) throw new Error(source.file + " HTTP " + response.status);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 50 * 1024 * 1024) throw new Error(source.file + " too large");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    source.fetchedAt = new Date().toISOString();
    source.sha256 = createHash("sha256").update(body).digest("hex");
    await fs.writeFile(path.join(directory, source.file), body);
    console.log(source.file, bytes, "bytes");
  }
  await fs.writeFile(manifest, JSON.stringify(data, null, 2) + "\n");
  execFileSync(process.execPath, ["--import", "tsx", "scripts/config/validate.ts", "--root", staging],
    { cwd: backend, stdio: "inherit" });
  const target = path.join(config, "blocklists");
  const previous = path.join(staging, "previous");
  await fs.rename(target, previous);
  try {
    await fs.rename(directory, target);
  } catch (error) {
    await fs.rename(previous, target);
    throw error;
  }
} finally {
  await fs.rm(staging, { recursive: true, force: true });
}
