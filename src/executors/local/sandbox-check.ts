import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SandboxCheckStatus = "pass" | "warn" | "fail";

export interface SandboxCheckItem {
  name:
    | "platform"
    | "kernel_landlock"
    | "seccomp"
    | "nono_binary"
    | "filesystem_boundaries";
  status: SandboxCheckStatus;
  detail: string;
}

export interface SandboxCompatibilityReport {
  compatible: boolean;
  requireNono: boolean;
  platform: string;
  kernelRelease: string;
  landlockSupported: boolean;
  seccompSupported: boolean;
  seccompMode: number | null;
  nonoAvailable: boolean;
  nonoVersion?: string;
  snapshotReadOnlyVerified: boolean;
  attemptDirWritableVerified: boolean;
  checks: SandboxCheckItem[];
  blockingReasons: string[];
  checkedAt: string;
}

export interface BinaryProbeResult {
  available: boolean;
  version?: string;
  error?: string;
}

export interface SandboxCheckOptions {
  requireNono?: boolean;
  nonoBinary?: string;
  snapshotRoot?: string;
  attemptDir?: string;
  /** Dependency injection overrides for deterministic unit tests. */
  platform?: NodeJS.Platform;
  kernelRelease?: string;
  lsmListPath?: string;
  procStatusPath?: string;
  probeBinary?: (binary: string) => Promise<BinaryProbeResult>;
}

export class SandboxEnforcementError extends Error {
  readonly report: SandboxCompatibilityReport;
  readonly reasons: string[];

  constructor(report: SandboxCompatibilityReport) {
    const reasons =
      report.blockingReasons.length > 0
        ? report.blockingReasons
        : ["Required sandbox controls could not be verified."];
    const message = [
      "Sandbox enforcement failed (fail-closed): refusing to launch review worker.",
      ...reasons.map((r) => `  - ${r}`),
      "Run `pi-review sandbox-check --require-nono` for diagnostics, install `nono` on a Linux host with Landlock+seccomp, or use the packaged OCI image.",
    ].join("\n");
    super(message);
    this.name = "SandboxEnforcementError";
    this.report = report;
    this.reasons = reasons;
  }
}

export function parseLinuxKernelVersion(
  release: string,
): { major: number; minor: number } | null {
  const match = /^(\d+)\.(\d+)/.exec(release.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

function isKernelAtLeast(
  version: { major: number; minor: number } | null,
  minMajor: number,
  minMinor: number,
): boolean {
  if (!version) return false;
  if (version.major !== minMajor) return version.major > minMajor;
  return version.minor >= minMinor;
}

async function defaultProbeBinary(binary: string): Promise<BinaryProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["--version"], {
      timeout: 3_000,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const firstLine = combined.split(/\r?\n/)[0]?.trim();
    return {
      available: true,
      version: firstLine && firstLine.length > 0 ? firstLine : "available",
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const detail =
      code === "ENOENT"
        ? `Binary "${binary}" not found in PATH`
        : err instanceof Error
          ? err.message
          : String(err);
    return { available: false, error: detail };
  }
}

async function checkDirectoryReadOnly(dirPath: string): Promise<{
  verified: boolean;
  detail: string;
}> {
  const probeFile = path.join(
    dirPath,
    `.pi-review-ro-probe-${process.pid}-${Date.now()}`,
  );
  try {
    await writeFile(probeFile, "probe", "utf8");
    // Write succeeded — clean up immediately!
    await unlink(probeFile).catch(() => undefined);

    // If running as root (uid 0), POSIX mode 0555 can still be bypassed by root,
    // so check whether write bits are stripped on the directory itself.
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (isRoot) {
      const st = await stat(dirPath);
      if ((st.mode & 0o222) === 0) {
        return {
          verified: true,
          detail: `Snapshot directory ${dirPath} has read-only mode (0${(st.mode & 0o777).toString(8)}); running as root bypasses DAC write check.`,
        };
      }
    }

    return {
      verified: false,
      detail: `Snapshot directory ${dirPath} is writable; expected read-only snapshot boundary.`,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
      return {
        verified: true,
        detail: `Write to snapshot directory ${dirPath} denied (${code}).`,
      };
    }
    return {
      verified: false,
      detail: `Unexpected error probing snapshot directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkDirectoryWritable(dirPath: string): Promise<{
  verified: boolean;
  detail: string;
}> {
  const probeFile = path.join(
    dirPath,
    `.pi-review-rw-probe-${process.pid}-${Date.now()}`,
  );
  try {
    await mkdir(dirPath, { recursive: true });
    await writeFile(probeFile, "ok\n", "utf8");
    await unlink(probeFile);
    return {
      verified: true,
      detail: `Attempt directory ${dirPath} is writable.`,
    };
  } catch (err) {
    return {
      verified: false,
      detail: `Attempt directory ${dirPath} is not writable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function checkSandboxCompatibility(
  options: SandboxCheckOptions = {},
): Promise<SandboxCompatibilityReport> {
  const requireNono = options.requireNono ?? false;
  const nonoBinary = options.nonoBinary ?? "nono";
  const platform = options.platform ?? process.platform;
  const kernelRelease = options.kernelRelease ?? os.release();
  const lsmListPath = options.lsmListPath ?? "/sys/kernel/security/lsm";
  const procStatusPath = options.procStatusPath ?? "/proc/self/status";
  const probeBinary = options.probeBinary ?? defaultProbeBinary;

  const checks: SandboxCheckItem[] = [];
  const blockingReasons: string[] = [];

  // 1. Platform check
  const isLinux = platform === "linux";
  if (isLinux) {
    checks.push({
      name: "platform",
      status: "pass",
      detail: `Linux host detected (${kernelRelease}).`,
    });
  } else {
    const detail = `Host platform is "${platform}"; kernel Landlock/seccomp sandboxing requires Linux.`;
    checks.push({
      name: "platform",
      status: requireNono ? "fail" : "warn",
      detail,
    });
    if (requireNono) blockingReasons.push(detail);
  }

  // 2. Kernel / Landlock check
  let landlockSupported = false;
  if (isLinux) {
    const parsedVersion = parseLinuxKernelVersion(kernelRelease);
    try {
      const lsmContent = (await readFile(lsmListPath, "utf8")).trim();
      const activeLsms = lsmContent
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (activeLsms.includes("landlock")) {
        landlockSupported = true;
        checks.push({
          name: "kernel_landlock",
          status: "pass",
          detail: `Landlock LSM enabled (${lsmContent}, kernel ${kernelRelease}).`,
        });
      } else {
        const detail = `Landlock LSM not present in ${lsmListPath} (active: ${lsmContent || "none"}).`;
        checks.push({
          name: "kernel_landlock",
          status: requireNono ? "fail" : "warn",
          detail,
        });
        if (requireNono) blockingReasons.push(detail);
      }
    } catch {
      // /sys/kernel/security/lsm may be masked inside unprivileged containers;
      // fall back to checking Linux kernel >= 5.13.
      if (isKernelAtLeast(parsedVersion, 5, 13)) {
        landlockSupported = true;
        checks.push({
          name: "kernel_landlock",
          status: "pass",
          detail: `Kernel ${kernelRelease} (>= 5.13) supports Landlock (${lsmListPath} not readable).`,
        });
      } else {
        const detail = `Cannot verify Landlock support (${lsmListPath} unreadable and kernel "${kernelRelease}" < 5.13).`;
        checks.push({
          name: "kernel_landlock",
          status: requireNono ? "fail" : "warn",
          detail,
        });
        if (requireNono) blockingReasons.push(detail);
      }
    }
  } else {
    checks.push({
      name: "kernel_landlock",
      status: requireNono ? "fail" : "warn",
      detail: "Landlock is unavailable on non-Linux hosts.",
    });
    if (requireNono) {
      blockingReasons.push("Landlock is unavailable on non-Linux hosts.");
    }
  }

  // 3. Seccomp check
  let seccompSupported = false;
  let seccompMode: number | null = null;
  if (isLinux) {
    try {
      const statusText = await readFile(procStatusPath, "utf8");
      const match = /^Seccomp:\s*(\d+)/m.exec(statusText);
      if (match) {
        seccompMode = Number.parseInt(match[1]!, 10);
        seccompSupported = true;
        checks.push({
          name: "seccomp",
          status: "pass",
          detail: `Seccomp kernel support detected (current mode=${seccompMode}).`,
        });
      } else {
        const detail = `Seccomp field not found in ${procStatusPath}.`;
        checks.push({
          name: "seccomp",
          status: requireNono ? "fail" : "warn",
          detail,
        });
        if (requireNono) blockingReasons.push(detail);
      }
    } catch (err) {
      const detail = `Unable to inspect seccomp via ${procStatusPath}: ${err instanceof Error ? err.message : String(err)}`;
      checks.push({
        name: "seccomp",
        status: requireNono ? "fail" : "warn",
        detail,
      });
      if (requireNono) blockingReasons.push(detail);
    }
  } else {
    checks.push({
      name: "seccomp",
      status: requireNono ? "fail" : "warn",
      detail: "Seccomp is unavailable on non-Linux hosts.",
    });
    if (requireNono) {
      blockingReasons.push("Seccomp is unavailable on non-Linux hosts.");
    }
  }

  // 4. nono binary availability
  const nonoProbe = await probeBinary(nonoBinary);
  const nonoAvailable = nonoProbe.available;
  const nonoVersion = nonoProbe.version;
  if (nonoAvailable) {
    checks.push({
      name: "nono_binary",
      status: "pass",
      detail: `nono binary "${nonoBinary}" available (${nonoVersion}).`,
    });
  } else {
    const detail = `nono binary "${nonoBinary}" unavailable: ${nonoProbe.error ?? "not found"}.`;
    checks.push({
      name: "nono_binary",
      status: requireNono ? "fail" : "warn",
      detail,
    });
    if (requireNono) blockingReasons.push(detail);
  }

  // 5. Read-only snapshot + private attempt directory write boundaries
  let snapshotReadOnlyVerified = false;
  let attemptDirWritableVerified = false;
  let tempProbeRoot: string | null = null;
  let tempSnapshotDir: string | null = null;

  try {
    let snapshotDir = options.snapshotRoot;
    let attemptDir = options.attemptDir;

    if (!snapshotDir || !attemptDir) {
      tempProbeRoot = await mkdtemp(path.join(os.tmpdir(), "pi-review-sandbox-"));
      if (!snapshotDir) {
        tempSnapshotDir = path.join(tempProbeRoot, "snapshot");
        await mkdir(tempSnapshotDir, { recursive: true });
        await chmod(tempSnapshotDir, 0o555);
        snapshotDir = tempSnapshotDir;
      }
      if (!attemptDir) {
        attemptDir = path.join(tempProbeRoot, "attempt");
        await mkdir(attemptDir, { recursive: true, mode: 0o700 });
      }
    }

    const roCheck = await checkDirectoryReadOnly(snapshotDir);
    const rwCheck = await checkDirectoryWritable(attemptDir);
    snapshotReadOnlyVerified = roCheck.verified;
    attemptDirWritableVerified = rwCheck.verified;

    if (snapshotReadOnlyVerified && attemptDirWritableVerified) {
      checks.push({
        name: "filesystem_boundaries",
        status: "pass",
        detail: `${roCheck.detail} ${rwCheck.detail}`,
      });
    } else {
      const detail = `${roCheck.detail} ${rwCheck.detail}`;
      checks.push({
        name: "filesystem_boundaries",
        status: "fail",
        detail,
      });
      blockingReasons.push(detail);
    }
  } finally {
    if (tempSnapshotDir) {
      await chmod(tempSnapshotDir, 0o755).catch(() => undefined);
    }
    if (tempProbeRoot) {
      await rm(tempProbeRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const compatible = checks.every((c) => c.status !== "fail");

  return {
    compatible,
    requireNono,
    platform,
    kernelRelease,
    landlockSupported,
    seccompSupported,
    seccompMode,
    nonoAvailable,
    nonoVersion,
    snapshotReadOnlyVerified,
    attemptDirWritableVerified,
    checks,
    blockingReasons,
    checkedAt: new Date().toISOString(),
  };
}

export function formatSandboxCompatibilityReport(
  report: SandboxCompatibilityReport,
): string {
  const lines: string[] = [
    `Sandbox compatibility: ${report.compatible ? "PASS" : "FAIL"} (requireNono=${report.requireNono})`,
    `Host: ${report.platform} (${report.kernelRelease})`,
    "",
  ];
  for (const check of report.checks) {
    lines.push(`- [${check.status.toUpperCase()}] ${check.name}: ${check.detail}`);
  }
  if (report.blockingReasons.length > 0) {
    lines.push("");
    lines.push("Blocking reasons:");
    for (const reason of report.blockingReasons) {
      lines.push(`  * ${reason}`);
    }
  }
  return lines.join("\n");
}
