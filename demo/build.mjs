#!/usr/bin/env node
/**
 * Zero-dependency browser build for the TapGrant Interactive 1-Tap Approval Demo.
 *
 * Uses Node 22+'s built-in `stripTypeScriptTypes` to emit clean standard ES modules
 * directly from `ts/src/` and `demo/src/` into `demo/dist/` with zero npm dependencies.
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const tsSrcDir = join(repoRoot, "ts", "src");
const demoSrcDir = join(__dirname, "src");
const distDir = join(__dirname, "dist");
const distCoreDir = join(distDir, "core");

function rewriteSpecifiers(jsCode, mapSpecifier) {
  return jsCode.replace(
    /(\b(?:import|export)\b[\s\S]*?\bfrom\s*["'])([^"']+)(["'])/g,
    (_full, prefix, spec, suffix) => `${prefix}${mapSpecifier(spec)}${suffix}`,
  );
}

function compileTsFile(srcPath, outPath, mapSpecifier) {
  const raw = readFileSync(srcPath, "utf8");
  const stripped = stripTypeScriptTypes(raw, { mode: "transform" });
  const rewritten = rewriteSpecifiers(stripped, mapSpecifier);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rewritten, "utf8");
  return rewritten;
}

function verifyEmittedJs(filePath) {
  const content = readFileSync(filePath, "utf8");
  const rel = relative(repoRoot, filePath);

  // 1. Check JS syntax via Node's parser
  execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });

  // 2. Ensure zero Node-only APIs leak into browser bundle
  const forbidden = [/\bfrom\s*["']node:/, /\brequire\s*\(/, /\bprocess\./, /\bBuffer\b/];
  for (const pat of forbidden) {
    if (pat.test(content)) {
      throw new Error(`Browser safety check failed in ${rel}: matched ${pat}`);
    }
  }

  // 3. Verify every relative import resolves to an emitted file and no .ts imports remain
  const importRe = /\b(?:import|export)\b[\s\S]*?\bfrom\s*["']([^"']+)["']/g;
  for (const match of content.matchAll(importRe)) {
    const spec = match[1];
    if (spec.endsWith(".ts")) {
      throw new Error(`Unrewritten .ts specifier "${spec}" in ${rel}`);
    }
    if (spec.startsWith(".")) {
      const target = resolve(dirname(filePath), spec);
      if (!existsSync(target)) {
        throw new Error(`Broken relative import "${spec}" in ${rel} (missing ${target})`);
      }
    }
  }
}

function main() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distCoreDir, { recursive: true });

  const emittedJs = [];

  // 1. Compile real @tapgrant/core from ts/src/*.ts -> demo/dist/core/*.js
  for (const name of readdirSync(tsSrcDir).sort()) {
    if (!name.endsWith(".ts")) continue;
    const srcPath = join(tsSrcDir, name);
    const outPath = join(distCoreDir, name.replace(/\.ts$/, ".js"));
    compileTsFile(srcPath, outPath, (spec) =>
      spec.startsWith("./") && spec.endsWith(".ts") ? spec.replace(/\.ts$/, ".js") : spec,
    );
    emittedJs.push(outPath);
  }

  // 2. Compile demo/src/*.ts -> demo/dist/*.js
  for (const name of readdirSync(demoSrcDir).sort()) {
    if (!name.endsWith(".ts")) continue;
    const srcPath = join(demoSrcDir, name);
    const outPath = join(distDir, name.replace(/\.ts$/, ".js"));
    compileTsFile(srcPath, outPath, (spec) => {
      if (spec.startsWith("../../ts/src/") && spec.endsWith(".ts")) {
        return `./core/${spec.slice("../../ts/src/".length).replace(/\.ts$/, ".js")}`;
      }
      if (spec.startsWith("./") && spec.endsWith(".ts")) {
        return spec.replace(/\.ts$/, ".js");
      }
      return spec;
    });
    emittedJs.push(outPath);
  }

  // 3. Copy static assets
  for (const asset of ["index.html", "styles.css"]) {
    copyFileSync(join(demoSrcDir, asset), join(distDir, asset));
  }
  writeFileSync(join(distDir, ".nojekyll"), "", "utf8");

  // 4. Verify all emitted ES modules
  for (const jsPath of emittedJs) {
    verifyEmittedJs(jsPath);
  }

  const totalBytes = emittedJs.reduce((sum, f) => sum + readFileSync(f).length, 0);
  console.log(
    `Built TapGrant browser demo -> ${relative(repoRoot, distDir)}/ (${emittedJs.length} ES modules, ${(totalBytes / 1024).toFixed(1)} KB JS, 0 dependencies)`,
  );
}

main();
