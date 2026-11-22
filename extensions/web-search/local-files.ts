import { openSync, readSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { ConfigurationError, isRecord } from "./config-schema.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
export interface LocalFile { exists: boolean; text?: string; revision: string; error?: string }
/** Bounded, strictly UTF-8 reads. Diagnostics never contain content or OS error text. */
export function readLocalFile(path: string): LocalFile {
  let fd: number;
  try { fd = openSync(path, "r"); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { exists: false, revision: "missing" } :
      { exists: true, revision: "unreadable", error: "File is not readable" };
  }
  try {
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const bytes = buffer.subarray(0, length);
    const revision = fingerprint(bytes);
    if (length > MAX_CONFIG_BYTES) return { exists: true, revision, error: "File exceeds 1 MiB" };
    try { return { exists: true, revision, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
    catch { return { exists: true, revision, error: "File must use valid UTF-8" }; }
  } catch { return { exists: true, revision: "unreadable", error: "File is not readable" }; }
  finally { closeSync(fd); }
}
/** Internal fingerprint only; never expose content hashes through UI/tool snapshots. */
export const fingerprint = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export function parseLocalObject(file: LocalFile, label: string): Record<string, unknown> {
  if (file.error) throw new ConfigurationError(`${label}: ${file.error}`);
  let parsed: unknown;
  try { parsed = JSON.parse(file.text ?? ""); } catch { throw new ConfigurationError(`${label}: invalid JSON`); }
  if (!isRecord(parsed)) throw new ConfigurationError(`${label}: expected an object`);
  return parsed;
}
