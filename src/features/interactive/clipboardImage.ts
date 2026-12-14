import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { ensureCurrentTmpDirExists } from '../../shared/utils/index.js';
import { MAX_INLINE_IMAGE_BYTES, type PastedImage } from './inlineImagePaste.js';

const CLIPBOARD_COMMAND_TIMEOUT_MS = 10_000;
const CLIPBOARD_COMMAND_MAX_BUFFER = 1024 * 1024;

const MACOS_CLIPBOARD_IMAGE_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('Foundation');

function writePasteboardData(type, outputPath) {
  const data = $.NSPasteboard.generalPasteboard.dataForType($(type));
  if (!data) {
    return false;
  }
  if (!data.writeToFileAtomically($(outputPath), true)) {
    throw new Error('Failed to write clipboard image data.');
  }
  return true;
}

function run(argv) {
  const pngPath = argv[0];
  const tiffPath = argv[1];
  if (writePasteboardData('public.png', pngPath)) {
    return 'png';
  }
  if (writePasteboardData('public.tiff', tiffPath)) {
    return 'tiff';
  }
  throw new Error('Clipboard does not contain a PNG or TIFF image.');
}
`;

const WINDOWS_NO_IMAGE_EXIT_CODE = 2;

// `powershell.exe -Command` joins trailing arguments into the command text instead of
// populating $args, so the output path travels through this environment variable.
const WINDOWS_OUTPUT_PATH_ENV = 'TAKT_CLIPBOARD_IMAGE_OUTPUT_PATH';

const WINDOWS_CLIPBOARD_IMAGE_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -eq $image) { exit ${WINDOWS_NO_IMAGE_EXIT_CODE} }
try {
  $image.Save($env:${WINDOWS_OUTPUT_PATH_ENV}, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $image.Dispose()
}
`;

async function assertClipboardImageWithinLimit(filePath: string): Promise<void> {
  const stats = await stat(filePath);
  if (stats.size > MAX_INLINE_IMAGE_BYTES) {
    throw new Error(`Clipboard image exceeds the ${MAX_INLINE_IMAGE_BYTES} byte limit.`);
  }
}

async function execClipboardCommand(
  file: string,
  args: string[],
  abortSignal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  if (!childProcess.execFile) {
    throw new Error('node:child_process.execFile is required to read clipboard images.');
  }

  const execFileAsync = promisify(childProcess.execFile) as (
    command: string,
    commandArgs: string[],
    options: { timeout: number; maxBuffer: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;

  return execFileAsync(file, args, {
    timeout: CLIPBOARD_COMMAND_TIMEOUT_MS,
    maxBuffer: CLIPBOARD_COMMAND_MAX_BUFFER,
    ...(abortSignal ? { signal: abortSignal } : {}),
    ...(env ? { env } : {}),
  });
}

async function readMacOSClipboardImage(abortSignal?: AbortSignal): Promise<PastedImage> {
  const tempDir = await mkdtemp(path.join(ensureCurrentTmpDirExists(), 'takt-clipboard-image-'));
  const pngPath = path.join(tempDir, 'clipboard.png');
  const tiffPath = path.join(tempDir, 'clipboard.tiff');

  try {
    const { stdout } = await execClipboardCommand('osascript', [
      '-l',
      'JavaScript',
      '-e',
      MACOS_CLIPBOARD_IMAGE_SCRIPT,
      pngPath,
      tiffPath,
    ], abortSignal);

    if (stdout.trim() === 'tiff') {
      await execClipboardCommand('sips', [
        '-s',
        'format',
        'png',
        tiffPath,
        '--out',
        pngPath,
      ], abortSignal);
    }

    await assertClipboardImageWithinLimit(pngPath);
    return {
      mimeType: 'image/png',
      data: await readFile(pngPath),
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function readWindowsClipboardImage(abortSignal?: AbortSignal): Promise<PastedImage> {
  const tempDir = await mkdtemp(path.join(ensureCurrentTmpDirExists(), 'takt-clipboard-image-'));
  const pngPath = path.join(tempDir, 'clipboard.png');

  try {
    try {
      await execClipboardCommand('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        WINDOWS_CLIPBOARD_IMAGE_SCRIPT,
      ], abortSignal, { ...process.env, [WINDOWS_OUTPUT_PATH_ENV]: pngPath });
    } catch (error) {
      if ((error as { code?: unknown }).code === WINDOWS_NO_IMAGE_EXIT_CODE) {
        throw new Error('Clipboard does not contain an image.');
      }
      throw error;
    }

    await assertClipboardImageWithinLimit(pngPath);
    return {
      mimeType: 'image/png',
      data: await readFile(pngPath),
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** `abortSignal` terminates the clipboard subprocess; the temp dir is removed either way. */
export async function readClipboardImage(abortSignal?: AbortSignal): Promise<PastedImage> {
  if (process.platform === 'darwin') {
    return readMacOSClipboardImage(abortSignal);
  }
  if (process.platform === 'win32') {
    return readWindowsClipboardImage(abortSignal);
  }
  throw new Error(`Clipboard image paste is not supported on this OS (${process.platform}).`);
}
