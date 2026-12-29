import { spawn } from 'node:child_process';
import type { BinaryStatus } from '../types.js';

function runProbe(
  cmd: string,
  args: string[],
  timeoutMs = 5000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const proc = spawn(cmd, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({ ok: false, stdout, stderr });
      }
    }, timeoutMs);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr });
      }
    });

    proc.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout, stderr });
      }
    });
  });
}

export async function probeBinaries(): Promise<BinaryStatus> {
  const [ytDlpVer, ytDlpHelp, ffmpegVer] = await Promise.all([
    runProbe('yt-dlp', ['--version']),
    runProbe('yt-dlp', ['--help']),
    runProbe('ffmpeg', ['-version']),
  ]);

  const ytDlpVersion = ytDlpVer.ok
    ? ytDlpVer.stdout.trim().split(/\r?\n/)[0] || null
    : null;

  const ytDlpSupportsEjsFlag =
    ytDlpHelp.ok && ytDlpHelp.stdout.includes('--remote-components');
  const ytDlpSupportsJsRuntimes =
    ytDlpHelp.ok && ytDlpHelp.stdout.includes('--js-runtimes');

  return {
    node: process.version,
    ytDlp: ytDlpVersion,
    ytDlpSupportsEjsFlag,
    ytDlpSupportsJsRuntimes,
    ffmpeg: ffmpegVer.ok,
  };
}
