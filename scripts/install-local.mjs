#!/usr/bin/env node
// Installs this checkout as the global `bee` command, as a copy (not a link): later edits to the source
// do not change the installed version until this runs again. Usage: npm run install:local
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import console from "node:console";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const run = (cmd) => execSync(cmd, { stdio: "inherit" });
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
process.chdir(root);

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
run("npm run check");
rmSync("dist", { recursive: true, force: true }); // no stale files from deleted sources
run("npm run build");
const out = mkdtempSync(path.join(os.tmpdir(), "bee-pack-"));
run(`npm pack --silent --pack-destination "${out}"`);
run(`npm install -g "${path.join(out, `${name}-${version}.tgz`)}"`);
rmSync(out, { recursive: true, force: true });
console.log(`\ninstalled ${name} ${version}: run \`bee --version\` in a new terminal`);
