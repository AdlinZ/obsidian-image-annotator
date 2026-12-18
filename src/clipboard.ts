import { App, FileSystemAdapter, normalizePath, Platform } from "obsidian";

type Env = Record<string, string | undefined>;
interface NodeModules {
  child_process: { execFile(file: string, args: string[], options: { env?: Env; timeout: number; windowsHide: boolean }, callback: (error: Error | null) => void): unknown };
  process: { env: Env };
}
type NodeRequire = <K extends keyof NodeModules>(id: K) => NodeModules[K];

function nodeRequire(): NodeRequire | null {
  const req = (window as unknown as { require?: NodeRequire }).require;
  return Platform.isDesktopApp && typeof req === "function" ? req : null;
}

// Files reach the system clipboard through the OS shell: Chromium's clipboard API cannot hold file references.
export function canCopyFiles(app: App): boolean {
  return (Platform.isWin || Platform.isMacOS) && app.vault.adapter instanceof FileSystemAdapter && nodeRequire() !== null;
}

function run(req: NodeRequire, file: string, args: string[], env?: Env): Promise<void> {
  return new Promise((resolve, reject) => {
    // A cold PowerShell start can take several seconds on managed machines.
    req("child_process").execFile(file, args, { env, timeout: 30000, windowsHide: true }, error => error ? reject(error) : resolve());
  });
}

/** Puts a vault file on the system clipboard as a file, ready to paste into a file manager or an upload target. */
export async function copyFileToClipboard(app: App, vaultPath: string): Promise<void> {
  const adapter = app.vault.adapter, req = nodeRequire();
  if (!(adapter instanceof FileSystemAdapter) || !req) throw new Error("File clipboard is unavailable");
  const path = adapter.getFullPath(normalizePath(vaultPath));
  if (Platform.isWin) {
    // The path travels in the environment so no quoting or escaping of the command line is involved.
    const env = req("process").env;
    const shell = `${env.SystemRoot ?? env.windir ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    await run(req, shell, ["-NoProfile", "-NonInteractive", "-STA", "-Command", "Set-Clipboard -LiteralPath $env:VF_IA_COPY_FILE"], { ...env, VF_IA_COPY_FILE: path });
  } else if (Platform.isMacOS) {
    await run(req, "/usr/bin/osascript", ["-e", "on run argv", "-e", "set the clipboard to (POSIX file (item 1 of argv))", "-e", "end run", path]);
  } else throw new Error("File clipboard is unavailable");
}

/** Writes a flattened PNG into the plugin's own folder, replacing the previous one, and returns its vault path. */
export async function stageClipboardFile(app: App, dir: string, name: string, bytes: ArrayBuffer): Promise<string> {
  const adapter = app.vault.adapter;
  if (await adapter.exists(dir)) {
    for (const old of (await adapter.list(dir)).files) await adapter.remove(old).catch(() => { /* A file still being pasted stays until the next copy. */ });
  } else await adapter.mkdir(dir);
  const path = normalizePath(`${dir}/${name}`);
  await adapter.writeBinary(path, bytes);
  return path;
}
