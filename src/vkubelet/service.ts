import { spawn, spawnSync } from "node:child_process";
import { mkdir, open, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname } from "node:path";

/**
 * Starts vkubelet the way a kubelet is started: as a systemd service that restarts it when it
 * dies and starts it again at boot. Where systemd or passwordless sudo isn't there, it falls back
 * to a detached background process (which nothing restarts).
 */
export interface KubeletRunner {
  /** `systemd` with the unit's name, or `process` with the pid. */
  readonly kind: "systemd" | "process";
  readonly service?: string;
  readonly pid?: number;
}

export interface KubeletLaunch {
  readonly cluster: string;
  readonly cliPath: string;
  /** vkube's state directory, passed to `vkube --state`. */
  readonly stateDir: string;
  readonly logPath: string;
  /** Where the Virtax API address and key are kept for the service (mode 0600). */
  readonly envFile: string;
  readonly virtaxApi: string;
  readonly virtaxApiKey?: string;
}

export function serviceName(cluster: string): string {
  return `vkubelet-${cluster}.service`;
}

function unitPath(cluster: string): string {
  return `/etc/systemd/system/${serviceName(cluster)}`;
}

function sudo(args: string[], input?: string): { ok: boolean; out: string } {
  const r = spawnSync("sudo", ["-n", ...args], { input, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function systemdAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const sc = spawnSync("systemctl", ["is-system-running"], { encoding: "utf8" });
  if (sc.error) return false;
  return sudo(["true"]).ok;
}

export async function startKubelet(l: KubeletLaunch): Promise<KubeletRunner> {
  await mkdir(dirname(l.logPath), { recursive: true });
  await mkdir(dirname(l.envFile), { recursive: true });
  await writeFile(
    l.envFile,
    `VIRTAX_API=${l.virtaxApi}\n${l.virtaxApiKey ? `VIRTAX_API_KEY=${l.virtaxApiKey}\n` : ""}`,
    { mode: 0o600 },
  );

  if (systemdAvailable()) {
    const unit = [
      "[Unit]",
      `Description=vkubelet for the vkube cluster ${l.cluster} (runs its pods as Virtax VMs)`,
      "After=network-online.target virtax-control.service virtax-worker.service",
      "Wants=network-online.target",
      "",
      "[Service]",
      `User=${userInfo().username}`,
      `EnvironmentFile=${l.envFile}`,
      `ExecStart=${process.execPath} ${l.cliPath} --state ${l.stateDir} kubelet ${l.cluster}`,
      "Restart=always",
      "RestartSec=2",
      `StandardOutput=append:${l.logPath}`,
      `StandardError=append:${l.logPath}`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    const name = serviceName(l.cluster);
    const steps: [string[], string?][] = [
      [["tee", unitPath(l.cluster)], unit],
      [["systemctl", "daemon-reload"]],
      [["systemctl", "enable", "--now", name]],
    ];
    for (const [args, input] of steps) {
      const r = sudo(args, input);
      if (!r.ok) throw new Error(`Could not set up ${name} (${args.join(" ")}): ${r.out}`);
    }
    return { kind: "systemd", service: name };
  }

  const log = await open(l.logPath, "a");
  const child = spawn(process.execPath, [l.cliPath, "--state", l.stateDir, "kubelet", l.cluster], {
    detached: true,
    stdio: ["ignore", log.fd, log.fd],
    env: { ...process.env, VIRTAX_API: l.virtaxApi, ...(l.virtaxApiKey ? { VIRTAX_API_KEY: l.virtaxApiKey } : {}) },
  });
  child.unref();
  await log.close();
  if (!child.pid) throw new Error("Could not start vkubelet.");
  return { kind: "process", pid: child.pid };
}

/** Stops vkubelet (and keeps it stopped: the service is disabled, the process killed). */
export function stopKubelet(r: KubeletRunner | undefined, remove: boolean): void {
  if (!r) return;
  if (r.kind === "systemd" && r.service) {
    sudo(["systemctl", remove ? "disable" : "stop", ...(remove ? ["--now"] : []), r.service]);
    if (remove) {
      sudo(["rm", "-f", `/etc/systemd/system/${r.service}`]);
      sudo(["systemctl", "daemon-reload"]);
    }
    return;
  }
  if (r.pid) {
    try {
      process.kill(r.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/** Starts a stopped vkubelet service again (after `sleep`). A process runner can't be restarted here. */
export function resumeKubelet(r: KubeletRunner | undefined): boolean {
  if (r?.kind !== "systemd" || !r.service) return false;
  return sudo(["systemctl", "start", r.service]).ok;
}

/** `active`, `inactive`, `failed`, … for a service; `running`/`gone` for a process. */
export function kubeletState(r: KubeletRunner | undefined): string {
  if (!r) return "none";
  if (r.kind === "systemd" && r.service) {
    const s = spawnSync("systemctl", ["is-active", r.service], { encoding: "utf8" });
    return (s.stdout ?? "").trim() || "unknown";
  }
  if (r.pid) {
    try {
      process.kill(r.pid, 0);
      return "running";
    } catch {
      return "gone";
    }
  }
  return "none";
}
