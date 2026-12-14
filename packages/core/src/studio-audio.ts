import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const framesPerMs = 48;
const bytesPerFrame = 4; // 48 kHz stereo s16le

// WASAPI can omit silent packets. Keep their place on the timeline and
// tolerate small variations in callback scheduling within a continuous run.
export class AudioTimeline {
  private cursor = 0;
  readonly pcm: Buffer;

  constructor(limitMs: number) {
    this.pcm = Buffer.alloc(limitMs * framesPerMs * bytesPerFrame);
  }

  append(chunk: Buffer, elapsedMs: number): void {
    const end = Math.round(elapsedMs * framesPerMs) * bytesPerFrame;
    const start = end - chunk.length;
    if (start > this.cursor + 20 * framesPerMs * bytesPerFrame) this.cursor = start;
    if (this.cursor < this.pcm.length) this.cursor += chunk.copy(this.pcm, this.cursor);
  }
}

export async function startStudioAudio(pid: number, limitMs: number) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Studio audio requires native Windows x64');
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Missing Studio process ID');
  // Optional native package, absent on other CI platforms.
  const moduleName = 'loopback-capture';
  const addon: { LoopbackCapture: new () => {
    start(id: number, receive: (chunk: Buffer) => void): void;
    stop(): void;
    lastError: string | null;
  } } = (await import(moduleName)).default;
  const capture = new addon.LoopbackCapture();
  const timeline = new AudioTimeline(limitMs);
  let start = performance.now();
  capture.start(pid, chunk => timeline.append(chunk, performance.now() - start));
  start = performance.now();
  let stopped = false;
  let error: string | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    try {
      error = capture.lastError;
      capture.stop();
    } catch (e) {
      error = String(e);
    }
  };
  const timer = setTimeout(stop, limitMs);
  timer.unref();
  return {
    stop,
    async finish(ffmpeg: string, video: string, seconds: number) {
      stop();
      if (error) throw new Error(error);
      return muxStudioAudio(ffmpeg, video, seconds, timeline.pcm);
    },
  };
}

export async function muxStudioAudio(ffmpeg: string, video: string, seconds: number, pcm: Buffer) {
  const base = video + '-' + randomUUID();
  const wav = base + '.wav';
  const temp = base + '.mux.mp4';
  const samples = pcm.subarray(0, Math.round(seconds * 48000) * bytesPerFrame);
  try {
    const encoding = run(ffmpeg, [
      '-v', 'error', '-nostdin', '-n', '-i', video,
      '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac',
      '-movflags', '+faststart', temp,
      '-map', '1:a:0', '-c:a', 'pcm_s16le', wav,
    ], { windowsHide: true, timeout: 30000 });
    encoding.child.stdin?.on('error', () => undefined);
    encoding.child.stdin?.end(samples);
    await encoding;
    await fs.rename(temp, video);
    return { path: wav, silent: samples.every(value => value === 0) };
  } catch (error) {
    await Promise.all([wav, temp].map(file => fs.rm(file, { force: true }).catch(() => undefined)));
    throw error;
  }
}
