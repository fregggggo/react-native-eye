import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { run as defaultRun, TIMEOUTS } from "../core/exec.js";
import { DriverError } from "../core/errors.js";
import { VISION_OCR_SOURCE } from "./visionSource.js";
import type { OcrBackend, OcrLine, OcrResult } from "./backend.js";

export function defaultOcrCacheDir(): string {
  return process.env.RNE_CACHE_DIR ?? join(homedir(), "Library", "Caches", "react-native-eye");
}

export function ocrSourceHash(): string {
  return createHash("sha1").update(VISION_OCR_SOURCE).digest("hex").slice(0, 12);
}

// Two first calls in flight at once must not both run swiftc into the same path.
const inflight = new Map<string, Promise<string>>();

/** Upper bound for one background warm-up; the cold compile measured 2–6 min on an M1 Pro. */
const WARMUP_MAX_S = 600;

/**
 * One warm-up per helper binary across every server process: each session runs its own server,
 * and parallel warm-ups fight over the Neural Engine compiler so none of them finishes. A lock
 * older than the warm-up's own limit belongs to a warm-up that died, and is taken over.
 */
async function takeWarmupLock(lock: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await (await open(lock, "wx")).close();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age < WARMUP_MAX_S * 1000) return false;
      await rm(lock, { force: true });
    }
  }
  return false;
}

/**
 * Runs the helper once more, detached and unkilled, so Vision can finish compiling its model and
 * cache it. Killing the helper at the timeout aborted that compile, so every later call started
 * it over and timed out again, forever (2026-12-02). Detached: it outlives this server if needed.
 */
export async function startVisionWarmup(bin: string, pngPath: string): Promise<boolean> {
  const lock = `${bin}.warming`;
  if (!(await takeWarmupLock(lock))) return false;
  const copy = `${pngPath}.warmup.png`;
  try {
    await copyFile(pngPath, copy); // the caller deletes its screenshot right after we return
  } catch {
    await rm(lock, { force: true });
    return false;
  }
  spawn(
    "/bin/sh",
    [
      "-c",
      // the helper, a watchdog that kills it after $3 s, then the image copy and the lock go
      '"$1" "$2" >/dev/null 2>&1 & p=$!; (sleep "$3"; kill "$p" 2>/dev/null) & w=$!; wait "$p"; kill "$w" 2>/dev/null; rm -f "$2" "$4"',
      "rne-ocr-warmup",
      bin,
      copy,
      String(WARMUP_MAX_S),
      lock,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
  return true;
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Apple Vision, driven through a small Swift helper that is compiled once per
 * source version into the cache dir and reused from then on.
 */
export class VisionOcr implements OcrBackend {
  readonly name = "vision" as const;
  constructor(
    private runner: typeof defaultRun = defaultRun,
    private cacheDir: string = defaultOcrCacheDir(),
    private warmup: typeof startVisionWarmup = startVisionWarmup,
  ) {}

  /** Named after the source hash, so editing the Swift can never serve a stale helper. */
  binPath(): string {
    return join(this.cacheDir, `rne-ocr-${ocrSourceHash()}`);
  }

  async ensureBinary(): Promise<string> {
    const bin = this.binPath();
    if (await exists(bin)) return bin;
    let p = inflight.get(bin);
    if (!p) {
      p = this.compile(bin).finally(() => inflight.delete(bin));
      inflight.set(bin, p);
    }
    return p;
  }

  private async compile(bin: string): Promise<string> {
    const src = `${bin}.swift`;
    const tmp = `${bin}.tmp-${process.pid}`;
    try {
      await mkdir(this.cacheDir, { recursive: true });
      await writeFile(src, VISION_OCR_SOURCE);
      await this.runner("swiftc", ["-O", "-o", tmp, src], {
        timeoutMs: TIMEOUTS.compile,
        hint: "First use compiles a small Swift helper for Apple Vision; this happens once per version.",
      });
      await rename(tmp, bin); // atomic: a half-written binary is never at `bin`
      return bin;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/^swiftc not found/.test(msg)) {
        throw new DriverError(
          "OCR needs the Swift compiler. Install the Xcode Command Line Tools with `xcode-select --install` (or Xcode), then retry.",
        );
      }
      throw new DriverError(
        `OCR helper failed to compile (cache dir ${this.cacheDir}, override with RNE_CACHE_DIR): ${msg.slice(-1500)}`,
      );
    } finally {
      await rm(src, { force: true }).catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  async recognize(pngPath: string, opts?: { languages?: string[] }): Promise<OcrResult> {
    const bin = await this.ensureBinary();
    const args = [pngPath];
    if (opts?.languages?.length) args.push("--languages", opts.languages.join(","));
    // A non-zero exit surfaces from run() as "<bin> failed: <stderr>" — the
    // helper's own message (bad language, undecodable image), which is what
    // the agent should read.
    let stdout: string;
    try {
      ({ stdout } = await this.runner(bin, args, { timeoutMs: TIMEOUTS.ocr }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/timed out/i.test(msg)) throw err;
      const started = await this.warmup(bin, pngPath);
      throw new DriverError(
        `Vision OCR timed out after ${TIMEOUTS.ocr / 1000}s (normally about a second). Apple Vision is most likely ` +
          "compiling its text model for the Neural Engine, which happens once after a macOS update and takes a few minutes. " +
          `${started ? "That compile now continues in the background." : "A background compile is already running."} ` +
          "Don't wait for it: read the screen with get_layout or observe now, and retry read_screen_text in a few minutes.",
      );
    }
    let parsed: any;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new DriverError(`OCR helper returned invalid JSON: ${stdout.slice(0, 200)}`);
    }
    if (!parsed || typeof parsed.width !== "number" || typeof parsed.height !== "number" || !Array.isArray(parsed.lines)) {
      throw new DriverError("OCR helper returned an unexpected result shape");
    }
    const lines: OcrLine[] = parsed.lines
      .map((l: any) => ({
        text: String(l?.text ?? "").trim(),
        x: Number(l?.x),
        y: Number(l?.y),
        w: Number(l?.w),
        h: Number(l?.h),
        confidence: Number(l?.confidence),
      }))
      .filter((l: OcrLine) => l.text.length > 0 && [l.x, l.y, l.w, l.h].every(Number.isFinite));
    return { width: parsed.width, height: parsed.height, lines, backend: "vision" };
  }
}
