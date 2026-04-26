import { spawn, type ChildProcess } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { logger } from "../lib/logger";
import { JobController, CancellationError } from "./jobController";

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export interface VideoSegment {
  index: number; // 1-based
  filePath: string;
  fileName: string;
  size: number;
  isLast: boolean;
}

export interface SegmentVideoOpts {
  url: string;
  destDir: string;
  segmentPattern: string; // e.g. "Loveofmine.part%03d.mp4"
  segmentSeconds: number;
  totalDuration: number;
  controller: JobController;
  /**
   * Maximum number of completed-but-unconsumed segments allowed on disk.
   * When exceeded, ffmpeg is paused (SIGSTOP) until the consumer drains.
   * Defaults to 1 (i.e. peak disk = 2 segments: one being written, one waiting).
   */
  maxBufferedSegments?: number;
  /**
   * Called with seconds of source consumed by ffmpeg so far. Used to drive
   * a progress UI while no segment has yet completed.
   */
  onProgress?: (consumedSeconds: number, totalSeconds: number) => void;
  /**
   * Called once for every completed segment, in order. The pipeline waits
   * for this callback to resolve before yielding the next segment, which
   * provides backpressure all the way back to ffmpeg via SIGSTOP/SIGCONT.
   */
  onSegment: (seg: VideoSegment) => Promise<void>;
}

/**
 * Streams a remote video through ffmpeg, producing properly-indexed mp4
 * segments (each one a self-contained playable file with its own moov atom
 * and a 0-based timeline). ffmpeg pulls from the URL via HTTP Range requests
 * and writes one segment at a time. We pause/resume ffmpeg with SIGSTOP /
 * SIGCONT to keep at most `maxBufferedSegments + 1` files on disk.
 *
 * Uses `-c copy` so there's no re-encoding (fast, no quality loss). ffmpeg
 * cuts at the nearest keyframe before the requested boundary, so actual
 * segment durations may vary by a few seconds from `segmentSeconds`.
 */
export async function segmentVideoFromUrl(opts: SegmentVideoOpts): Promise<void> {
  const {
    url,
    destDir,
    segmentPattern,
    segmentSeconds,
    totalDuration,
    controller,
    onProgress,
    onSegment,
  } = opts;
  const maxBuffered = opts.maxBufferedSegments ?? 1;

  // ffmpeg writes seg files at this template.
  const outTemplate = path.join(destDir, segmentPattern);

  // Use `-segment_list pipe:1 -segment_list_type csv` so we get a CSV line
  // on stdout each time a segment is FINALIZED (closed/written). That's the
  // only reliable signal that a segment is complete.
  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-progress",
    "pipe:2", // structured progress on stderr
    "-user_agent",
    BROWSER_UA,
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "30",
    "-i",
    url,
    "-map",
    "0",
    "-c",
    "copy",
    "-f",
    "segment",
    "-segment_format",
    "mp4",
    "-segment_format_options",
    "movflags=+faststart+frag_keyframe+empty_moov+default_base_moof",
    "-segment_time",
    String(segmentSeconds),
    "-segment_time_delta",
    "0.5",
    "-reset_timestamps",
    "1",
    "-segment_list",
    "pipe:1",
    "-segment_list_type",
    "csv",
    "-y",
    outTemplate,
  ];

  logger.info(
    { url, segmentPattern, segmentSeconds, totalDuration },
    "spawning ffmpeg segment pipeline",
  );

  const proc: ChildProcess = spawn("ffmpeg", args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let paused = false;
  let exited = false;
  let exitCode: number | null = null;
  let exitErr: Error | null = null;
  let stderrTail = "";

  const completed: VideoSegment[] = [];
  let nextIndex = 1;
  let waitingResolver: (() => void) | null = null;

  const wakeWaiter = () => {
    if (waitingResolver) {
      const r = waitingResolver;
      waitingResolver = null;
      r();
    }
  };

  const pauseFfmpeg = () => {
    if (paused || exited) return;
    try {
      proc.kill("SIGSTOP");
      paused = true;
      logger.debug({ buffered: completed.length }, "ffmpeg paused (buffer full)");
    } catch (err) {
      logger.warn({ err }, "failed to SIGSTOP ffmpeg");
    }
  };
  const resumeFfmpeg = () => {
    if (!paused || exited) return;
    try {
      proc.kill("SIGCONT");
      paused = false;
      logger.debug("ffmpeg resumed");
    } catch (err) {
      logger.warn({ err }, "failed to SIGCONT ffmpeg");
    }
  };

  // Cancel hook: kill ffmpeg on user cancel.
  controller.onCancel(() => {
    try {
      if (paused) proc.kill("SIGCONT"); // CONT before TERM so it can clean up
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    exitErr = new CancellationError();
    wakeWaiter();
  });

  // stdout: csv lines, one per finalized segment. Format we use is just the
  // filename (csv default writes "filename,start_time,end_time").
  let stdoutBuf = "";
  proc.stdout!.on("data", async (chunk: Buffer) => {
    stdoutBuf += chunk.toString();
    let nl: number;
    while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      // csv line: "<filename>,<start>,<end>" — we only need the filename.
      const filename = line.split(",")[0]!.trim();
      const filePath = path.isAbsolute(filename)
        ? filename
        : path.join(destDir, filename);
      try {
        const stat = await fsp.stat(filePath);
        const seg: VideoSegment = {
          index: nextIndex++,
          filePath,
          fileName: path.basename(filePath),
          size: stat.size,
          isLast: false, // updated when ffmpeg exits
        };
        completed.push(seg);
        if (completed.length > maxBuffered) pauseFfmpeg();
        wakeWaiter();
      } catch (err) {
        logger.warn({ err, filePath }, "completed segment vanished");
      }
    }
  });

  // stderr: ffmpeg progress key=value lines. We extract `out_time_ms` which
  // tells us how many microseconds of source have been transcoded so far.
  let lastReportedSec = 0;
  proc.stderr!.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stderrTail = (stderrTail + text).slice(-2048);
    if (!onProgress) return;
    // out_time_ms=<microseconds>
    const matches = text.matchAll(/out_time_ms=(\d+)/g);
    let lastMs = -1;
    for (const m of matches) lastMs = Number(m[1]);
    if (lastMs >= 0) {
      const sec = lastMs / 1_000_000;
      if (sec >= lastReportedSec + 1) {
        lastReportedSec = sec;
        onProgress(sec, totalDuration);
      }
    }
  });

  proc.once("error", (err) => {
    exited = true;
    exitErr = err;
    wakeWaiter();
  });

  proc.once("exit", (code) => {
    exited = true;
    exitCode = code;
    if (code !== 0 && !controller.cancelled) {
      exitErr = new Error(
        `ffmpeg exited with code ${code}: ${stderrTail.slice(-500) || "no output"}`,
      );
    }
    wakeWaiter();
  });

  // Consumer loop: yield each completed segment to onSegment. Wait for the
  // callback to finish before resuming ffmpeg (this is the backpressure).
  try {
    while (true) {
      controller.throwIfCancelled();
      if (completed.length === 0) {
        if (exited) break;
        await new Promise<void>((resolve) => {
          waitingResolver = resolve;
        });
        continue;
      }
      const seg = completed.shift()!;
      // If we paused ffmpeg because the buffer was full, resume now that
      // we're about to drain a slot.
      if (paused && completed.length <= maxBuffered) resumeFfmpeg();
      // If this is the very last segment (ffmpeg exited and queue is now
      // empty), mark it so the consumer can finalize the upload UI.
      if (exited && completed.length === 0) {
        seg.isLast = true;
      }
      await onSegment(seg);
    }
    if (exitErr) throw exitErr;
    if (exitCode !== 0 && exitCode !== null) {
      throw new Error(
        `ffmpeg exited with code ${exitCode}: ${stderrTail.slice(-500) || "no output"}`,
      );
    }
  } finally {
    if (!exited) {
      try {
        if (paused) proc.kill("SIGCONT");
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Computes a safe `-segment_time` so each output segment will (probabilistically)
 * be no larger than `maxBytes`. We multiply by 0.85 as a safety margin since
 * `-c copy` only cuts at keyframes — the actual segment may run a bit long.
 */
export function computeSegmentSeconds(
  totalBytes: number,
  totalDuration: number,
  maxBytes: number,
): number {
  if (totalBytes <= 0 || totalDuration <= 0) return 1800; // 30 min fallback
  const bytesPerSec = totalBytes / totalDuration;
  const rawSec = (maxBytes * 0.85) / bytesPerSec;
  // Clamp to reasonable bounds: 60s minimum, 2h maximum per segment.
  return Math.max(60, Math.min(7200, Math.floor(rawSec)));
}
