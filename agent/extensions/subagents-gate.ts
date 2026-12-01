/**
 * Opt-in gate for the @tintinweb/pi-subagents package.
 *
 * Pi loads every package listed under "packages" in <agent-dir>/settings.json
 * at startup. That entry is kept with its "extensions" and "skills" lists
 * emptied, which tells Pi to keep the installation but load no resource from
 * it, so none of the subagents code runs unless you ask for it.
 *
 *   /subagents          report the recorded state and whether the tools are live
 *   /subagents on       restore the plain package entry, then reload
 *   /subagents off      empty the resource lists again, then reload
 *   /subagents toggle   move to the other state
 *
 * Only the user-scope entry in <agent-dir>/settings.json is managed. A package
 * declared in project .pi/settings.json, or loaded with `pi -e`, is left alone.
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

/** Package this gate controls. `pi install npm:@tintinweb/pi-subagents` writes the same string. */
const GATED_PACKAGE_SOURCE = "npm:@tintinweb/pi-subagents";
/** Resource types the gate empties. Other filters, such as "prompts", are preserved. */
const SWITCHED_RESOURCES = ["extensions", "skills"];
/** Tools the package registers, used to check what actually loaded. */
const PACKAGE_TOOLS = ["Agent", "SubagentWorkflow"];
const COMMAND_NAME = "subagents";
const COMMAND_ARGUMENTS = ["on", "off", "toggle", "status"];
const SETTINGS_BASENAME = "settings.json";

type Action = "status" | "on" | "off" | "toggle";
type JsonObject = Record<string, unknown>;

interface SettingsDocument {
  path: string;
  data: JsonObject;
  /** Whether the file on disk ended with a newline, so the shape survives the rewrite. */
  trailingNewline: boolean;
}

// ---------------------------------------------------------------------------
// Package entry model — pure functions over the settings shape
// ---------------------------------------------------------------------------

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function packageEntries(settings: JsonObject): unknown[] {
  return Array.isArray(settings.packages) ? settings.packages : [];
}

/** Source string of a package entry, which is either the string or the object form. */
function sourceOf(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (isJsonObject(entry) && typeof entry.source === "string") return entry.source;
  return undefined;
}

/** npm identity without the version, so "@tintinweb/pi-subagents@0.26.3" matches too. */
function identityOf(source: string): string {
  const spec = source.startsWith("npm:") ? source.slice("npm:".length) : source;
  const versionAt = spec.lastIndexOf("@");
  return versionAt > 0 ? spec.slice(0, versionAt) : spec;
}

function isGatedEntry(entry: unknown): boolean {
  const source = sourceOf(entry);
  return source !== undefined && identityOf(source) === identityOf(GATED_PACKAGE_SOURCE);
}

function isSwitchedResource(key: string): boolean {
  return SWITCHED_RESOURCES.includes(key);
}

function hasInclusionPattern(patterns: unknown): boolean {
  if (!Array.isArray(patterns)) return false;
  return patterns.some(
    (pattern) => typeof pattern === "string" && !pattern.startsWith("!") && !pattern.startsWith("-"),
  );
}

/** Whether Pi would load extensions from this entry on the next start. */
function loadsExtensions(entry: unknown): boolean {
  if (typeof entry === "string") return true;
  if (!isJsonObject(entry)) return false;
  if (entry.autoload === false) return hasInclusionPattern(entry.extensions);
  return !Array.isArray(entry.extensions) || entry.extensions.length > 0;
}

/** Entry with the gated resource lists dropped, collapsed back to the string form when possible. */
function entryWithResourcesFree(entry: unknown): unknown {
  if (!isJsonObject(entry) || typeof entry.source !== "string") return entry;
  const kept: JsonObject = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === "source" || key === "autoload" || isSwitchedResource(key)) continue;
    kept[key] = value;
  }
  return Object.keys(kept).length === 0 ? entry.source : { source: entry.source, ...kept };
}

/** Entry with the gated resource lists emptied, which stops Pi from loading them. */
function entryWithResourcesEmptied(entry: unknown): JsonObject {
  const free = entryWithResourcesFree(entry);
  const emptied: JsonObject = isJsonObject(free) ? { ...free } : { source: String(free) };
  for (const resource of SWITCHED_RESOURCES) emptied[resource] = [];
  return emptied;
}

function withGateDeclared(entries: unknown[]): unknown[] {
  return entries.some(isGatedEntry) ? entries : [...entries, GATED_PACKAGE_SOURCE];
}

function withGateOn(entries: unknown[]): unknown[] {
  return entries.map((entry) => (isGatedEntry(entry) ? entryWithResourcesFree(entry) : entry));
}

function withGateOff(entries: unknown[]): unknown[] {
  return entries.map((entry) => (isGatedEntry(entry) ? entryWithResourcesEmptied(entry) : entry));
}

function sameEntries(left: unknown[], right: unknown[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// ---------------------------------------------------------------------------
// Settings file access
// ---------------------------------------------------------------------------

function settingsPath(): string {
  return join(getAgentDir(), SETTINGS_BASENAME);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

async function loadSettings(path: string): Promise<SettingsDocument> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return { path, data: {}, trailingNewline: true };
    throw error;
  }
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!isJsonObject(parsed)) throw new Error(`${path} does not hold a JSON object.`);
  return { path, data: parsed, trailingNewline: raw.endsWith("\n") };
}

/** Permission bits of an existing file, or undefined when it does not exist yet. */
async function existingMode(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch {
    return undefined;
  }
}

/** Replace the file through a temporary copy so a crash cannot leave it half written. */
async function saveSettings(document: SettingsDocument): Promise<void> {
  const text = JSON.stringify(document.data, null, 2) + (document.trailingNewline ? "\n" : "");
  await mkdir(dirname(document.path), { recursive: true });
  const tempPath = `${document.path}.${process.pid}.tmp`;
  const mode = await existingMode(document.path);
  await writeFile(tempPath, text, mode === undefined ? "utf8" : { encoding: "utf8", mode });
  if (mode !== undefined) await chmod(tempPath, mode);
  await rename(tempPath, document.path);
}

// ---------------------------------------------------------------------------
// Command behaviour
// ---------------------------------------------------------------------------

const ACTION_ALIASES = new Map<string, Action>([
  ["status", "status"],
  ["on", "on"],
  ["enable", "on"],
  ["off", "off"],
  ["disable", "off"],
  ["toggle", "toggle"],
]);

function parseAction(argument: string): Action | undefined {
  const normalized = argument.trim().toLowerCase();
  return normalized === "" ? "status" : ACTION_ALIASES.get(normalized);
}

function gateIsLive(pi: ExtensionAPI): boolean {
  const registered = new Set(pi.getAllTools().map((tool) => tool.name));
  return PACKAGE_TOOLS.some((tool) => registered.has(tool));
}

/** Settings decide the state; an undeclared package falls back to what is loaded. */
function gateIsOn(document: SettingsDocument, pi: ExtensionAPI): boolean {
  const entry = packageEntries(document.data).find(isGatedEntry);
  return entry === undefined ? gateIsLive(pi) : loadsExtensions(entry);
}

function displayPath(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportState(pi: ExtensionAPI, document: SettingsDocument, ui: ExtensionCommandContext["ui"]): void {
  const where = `Settings: ${displayPath(document.path)}`;
  const entry = packageEntries(document.data).find(isGatedEntry);
  if (gateIsLive(pi)) {
    ui.notify(`Subagents are on. Run /subagents off to turn them off. ${where}`, "info");
    return;
  }
  if (entry === undefined) {
    ui.notify(
      `Subagents are off: ${GATED_PACKAGE_SOURCE} is not declared. Run /subagents on to declare and load it. ${where}`,
      "info",
    );
    return;
  }
  if (!loadsExtensions(entry)) {
    ui.notify(`Subagents are off, which is the default. Run /subagents on to turn them on. ${where}`, "info");
    return;
  }
  ui.notify(`Settings turn subagents on, but their tools are not loaded. Run /reload to apply. ${where}`, "warning");
}

async function applyState(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  document: SettingsDocument,
  enable: boolean,
): Promise<void> {
  const entries = packageEntries(document.data);
  if (!enable && !entries.some(isGatedEntry)) {
    ctx.ui.notify(
      `${GATED_PACKAGE_SOURCE} is not declared in ${displayPath(document.path)}, so there is nothing to turn off.`,
      "info",
    );
    return;
  }

  const next = enable ? withGateOn(withGateDeclared(entries)) : withGateOff(entries);
  if (!sameEntries(entries, next)) {
    document.data = { ...document.data, packages: next };
    await saveSettings(document);
  }
  if (sameEntries(entries, next) && gateIsLive(pi) === enable) {
    ctx.ui.notify(`Subagents are already ${enable ? "on" : "off"}.`, "info");
    return;
  }

  ctx.ui.notify(
    enable
      ? `Subagents enabled in ${displayPath(document.path)}. Reloading now; Pi installs ${GATED_PACKAGE_SOURCE} when it is missing.`
      : `Subagents disabled in ${displayPath(document.path)}. Reloading now.`,
    "info",
  );
  await reload(ctx);
}

/** Reload is unavailable outside interactive sessions, so say how to apply the change instead. */
async function reload(ctx: ExtensionCommandContext): Promise<void> {
  try {
    await ctx.reload();
  } catch (error) {
    ctx.ui.notify(`Could not reload: ${errorMessage(error)} Run /reload to apply.`, "warning");
  }
}

function completeArgument(prefix: string): AutocompleteItem[] | null {
  const items = COMMAND_ARGUMENTS.filter((argument) => argument.startsWith(prefix)).map((argument) => ({
    value: argument,
    label: argument,
  }));
  return items.length > 0 ? items : null;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand(COMMAND_NAME, {
    description: `Turn the ${GATED_PACKAGE_SOURCE} extension on or off. It is off by default.`,
    getArgumentCompletions: completeArgument,
    handler: async (argument, ctx) => {
      const action = parseAction(argument);
      if (action === undefined) {
        ctx.ui.notify(`Unknown argument "${argument}". Usage: /subagents [${COMMAND_ARGUMENTS.join("|")}]`, "warning");
        return;
      }

      let document: SettingsDocument;
      try {
        document = await loadSettings(settingsPath());
      } catch (error) {
        ctx.ui.notify(`Could not read ${displayPath(settingsPath())}: ${errorMessage(error)}`, "error");
        return;
      }

      if (action === "status") {
        reportState(pi, document, ctx.ui);
        return;
      }
      const enable = action === "on" || (action === "toggle" && !gateIsOn(document, pi));
      await applyState(pi, ctx, document, enable);
    },
  });
}
