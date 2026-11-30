import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function measureAudioSeconds(buffer: Buffer): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), 'intelx-audio-'));
  try {
    const file = join(directory, 'upload');
    await writeFile(file, buffer);
    const { stdout } = await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-i', file,
      '-map', '0:a:0', '-t', '601', '-f', 'null', '-', '-progress', 'pipe:1'], { timeout: 30000, maxBuffer: 1024 * 1024 });
    const values = [...stdout.matchAll(/out_time_us=(\d+)/g)].map(m => Number(m[1]) / 1000000);
    const seconds = Math.max(0, ...values);
    if (!seconds || seconds > 600) throw new Error('Audio must be readable and no longer than ten minutes');
    return Math.max(10, Math.ceil(seconds));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
