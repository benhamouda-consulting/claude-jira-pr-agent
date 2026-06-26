// Loads config.json and .env (minimal parser, no dependency).
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadEnv() {
  const path = join(root, ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnv();

const configPath = join(root, "config.json");
if (!existsSync(configPath)) {
  throw new Error("config.json not found. Copy config.example.json to config.json and fill it in.");
}

export const config = JSON.parse(readFileSync(configPath, "utf8"));
export const ROOT = root;

export function requireEnv(name) {
  const value = process.env[name];
  if (!value || value.startsWith("PLACEHOLDER_")) {
    throw new Error(`Missing ${name}. Set it in .env before running.`);
  }
  return value;
}
