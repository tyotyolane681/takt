import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mockExecFile,
}));

import { readClipboardImage } from '../features/interactive/clipboardImage.js';
import { MAX_INLINE_IMAGE_BYTES } from '../features/interactive/inlineImagePaste.js';

type ExecFilePromisified = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
let originalTmpDir: string | undefined;
const tempRoots = new Set<string>();

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform,
  });
}

function setExecFilePromisified(implementation: ExecFilePromisified): void {
  const execFileWithPromisify = mockExecFile as unknown as {
    [promisify.custom]: ExecFilePromisified;
  };
  execFileWithPromisify[promisify.custom] = implementation;
}

/**
 * Resolves the PNG output path the way powershell.exe does: the script (last argument)
 * reads `$env:NAME`, and `options.env[NAME]` carries the path. `-Command` does not
 * populate `$args`, so the path must not be passed as a trailing argument.
 */
function resolveWindowsOutputPath(
  args: string[],
  options: { env?: NodeJS.ProcessEnv },
): string {
  const script = args[args.length - 1] ?? '';
  const names = Object.keys(options.env ?? {}).filter(
    (name) => script.includes(`$env:${name}`) && options.env?.[name] !== process.env[name],
  );
  if (names.length !== 1) {
    throw new Error('Script does not read the output path from a single environment variable set by the caller.');
  }
  const pngPath = options.env?.[names[0]!];
  if (pngPath === undefined || args.includes(pngPath)) {
    throw new Error('Clipboard PNG path must be passed through env, not as a command argument.');
  }
  return pngPath;
}

describe('readClipboardImage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    originalTmpDir = process.env.TMPDIR;
    setPlatform('darwin');
  });

  afterEach(() => {
    if (originalPlatform === undefined) {
      Reflect.deleteProperty(process, 'platform');
    } else {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    if (originalTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = originalTmpDir;
    }
    for (const root of tempRoots) {
      rmSync(root, { recursive: true, force: true });
    }
    tempRoots.clear();
  });

  it('should create a missing TMPDIR before reading clipboard image data', async () => {
    const parentDir = mkdtempSync(join(tmpdir(), 'takt-clipboard-missing-tmp-parent-'));
    tempRoots.add(parentDir);
    const missingTmpDir = join(parentDir, 'missing', 'tmp');
    process.env.TMPDIR = missingTmpDir;

    const execFileAsync = vi.fn(async (file: string, args: string[]) => {
      if (file !== 'osascript') {
        throw new Error(`Unexpected clipboard command: ${file}`);
      }
      expect(existsSync(missingTmpDir)).toBe(true);
      const pngPath = args[args.length - 2];
      if (pngPath === undefined) {
        throw new Error('Clipboard PNG path was not provided.');
      }
      writeFileSync(pngPath, Buffer.from('png-data'));
      return { stdout: 'png\n', stderr: '' };
    });
    setExecFilePromisified(execFileAsync);

    const image = await readClipboardImage();

    expect(image).toEqual({
      mimeType: 'image/png',
      data: Buffer.from('png-data'),
    });
    expect(execFileAsync).toHaveBeenCalledWith(
      'osascript',
      expect.any(Array),
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
  });

  describe('win32', () => {
    beforeEach(() => {
      setPlatform('win32');
    });

    it('should read the clipboard image through powershell.exe as PNG and remove the temp dir', async () => {
      let tempDirSeen: string | undefined;
      const execFileAsync = vi.fn(async (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        expect(file).toBe('powershell.exe');
        const pngPath = resolveWindowsOutputPath(args, options);
        tempDirSeen = dirname(pngPath);
        writeFileSync(pngPath, Buffer.from('win-png'));
        return { stdout: '', stderr: '' };
      });
      setExecFilePromisified(execFileAsync);

      const image = await readClipboardImage();

      expect(image).toEqual({ mimeType: 'image/png', data: Buffer.from('win-png') });
      const args = execFileAsync.mock.calls[0]![1];
      expect(args).toEqual(expect.arrayContaining(['-NoProfile', '-NonInteractive', '-STA', '-Command']));
      expect(execFileAsync.mock.calls[0]![2]).toEqual({
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: expect.any(Object),
      });
      expect(tempDirSeen).toBeDefined();
      expect(existsSync(tempDirSeen!)).toBe(false);
    });

    it('should pass an output path containing spaces unchanged through env', async () => {
      const parentDir = mkdtempSync(join(tmpdir(), 'takt clipboard spaced parent-'));
      tempRoots.add(parentDir);
      process.env.TMPDIR = parentDir;
      let pngPathSeen: string | undefined;
      setExecFilePromisified(async (_file, args, options) => {
        pngPathSeen = resolveWindowsOutputPath(args, options);
        writeFileSync(pngPathSeen, Buffer.from('win-png'));
        return { stdout: '', stderr: '' };
      });

      await readClipboardImage();

      expect(pngPathSeen).toBeDefined();
      expect(pngPathSeen).toContain(' ');
    });

    it('should report that the clipboard has no image when powershell exits with code 2', async () => {
      let tempDirSeen: string | undefined;
      setExecFilePromisified(async (_file, args, options) => {
        tempDirSeen = dirname(resolveWindowsOutputPath(args, options));
        throw Object.assign(new Error('Command failed'), { code: 2 });
      });

      await expect(readClipboardImage()).rejects.toThrow('Clipboard does not contain an image.');
      expect(tempDirSeen).toBeDefined();
      expect(existsSync(tempDirSeen!)).toBe(false);
    });

    it('should propagate other powershell failures unchanged', async () => {
      const failure = Object.assign(new Error('powershell exploded'), { code: 1 });
      setExecFilePromisified(async () => {
        throw failure;
      });

      await expect(readClipboardImage()).rejects.toBe(failure);
    });

    it('should reject a clipboard image over the size limit and still remove the temp dir', async () => {
      let tempDirSeen: string | undefined;
      setExecFilePromisified(async (_file, args, options) => {
        const pngPath = resolveWindowsOutputPath(args, options);
        tempDirSeen = dirname(pngPath);
        writeFileSync(pngPath, Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 1));
        return { stdout: '', stderr: '' };
      });

      await expect(readClipboardImage()).rejects.toThrow(/byte limit/);
      expect(existsSync(tempDirSeen!)).toBe(false);
    });
  });

  it('should report unsupported OS on linux without claiming macOS-only', async () => {
    setPlatform('linux');
    const execFileAsync = vi.fn();
    setExecFilePromisified(execFileAsync);

    const error = await readClipboardImage().then(
      () => undefined,
      (e: unknown) => e as Error,
    );

    expect(error?.message).toMatch(/not supported on this OS/i);
    expect(error?.message).not.toMatch(/only on macOS/i);
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});
