import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import type {
  ClusterRecord,
  ClusterSnapshot,
  ForkEvent,
  VKubeStateFile,
} from "./types.js";

export const DEFAULT_STATE_DIR = resolve(homedir(), ".vkube");
export const DEFAULT_STATE_FILE = resolve(DEFAULT_STATE_DIR, "state.json");

const MAX_EVENTS = 200;

function emptyState(): VKubeStateFile {
  return { version: 1, clusters: [], snapshots: [], events: [] };
}

export class StateStore {
  readonly filePath: string;
  readonly kubeconfigDir: string;
  private state: VKubeStateFile = emptyState();
  private loaded = false;

  constructor(filePath: string = DEFAULT_STATE_FILE) {
    this.filePath = resolve(filePath);
    this.kubeconfigDir = resolve(dirname(this.filePath), "kubeconfigs");
  }

  async load(): Promise<VKubeStateFile> {
    if (this.loaded) return this.state;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<VKubeStateFile>;
      this.state = {
        version: 1,
        clusters: Array.isArray(parsed.clusters) ? parsed.clusters : [],
        snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
        events: Array.isArray(parsed.events) ? parsed.events : [],
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
      this.state = emptyState();
    }
    this.loaded = true;
    return this.state;
  }

  /** Atomic write (temp file + rename) so crashes never leave half-written JSON. */
  async save(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    await rename(tmp, this.filePath);
  }

  getClusters(): readonly ClusterRecord[] {
    return this.state.clusters;
  }

  getCluster(name: string): ClusterRecord | undefined {
    return this.state.clusters.find((c) => c.name === name);
  }

  async upsertCluster(cluster: ClusterRecord): Promise<ClusterRecord> {
    await this.load();
    const idx = this.state.clusters.findIndex((c) => c.name === cluster.name);
    if (idx === -1) {
      this.state.clusters.push(cluster);
    } else {
      this.state.clusters[idx] = cluster;
    }
    await this.save();
    return cluster;
  }

  async removeCluster(name: string): Promise<void> {
    await this.load();
    this.state.clusters = this.state.clusters.filter((c) => c.name !== name);
    await this.save();
  }

  getSnapshots(clusterName?: string): readonly ClusterSnapshot[] {
    if (!clusterName) return this.state.snapshots;
    return this.state.snapshots.filter((s) => s.clusterName === clusterName);
  }

  getSnapshot(nameOrId: string, clusterName?: string): ClusterSnapshot | undefined {
    return this.state.snapshots.find((s) => {
      const matchIdOrName = s.id === nameOrId || s.name === nameOrId;
      if (!matchIdOrName) return false;
      return clusterName ? s.clusterName === clusterName : true;
    });
  }

  async addSnapshot(snapshot: ClusterSnapshot): Promise<ClusterSnapshot> {
    await this.load();
    this.state.snapshots.unshift(snapshot);
    await this.save();
    return snapshot;
  }

  async removeSnapshot(snapshotId: string): Promise<void> {
    await this.load();
    this.state.snapshots = this.state.snapshots.filter((s) => s.id !== snapshotId);
    await this.save();
  }

  getEvents(): readonly ForkEvent[] {
    return this.state.events;
  }

  async recordEvent(event: Omit<ForkEvent, "id" | "at">): Promise<ForkEvent> {
    await this.load();
    const full: ForkEvent = {
      ...event,
      id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
    };
    this.state.events.unshift(full);
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(0, MAX_EVENTS);
    }
    await this.save();
    return full;
  }

  async writeKubeconfig(clusterName: string, content: string): Promise<string> {
    await mkdir(this.kubeconfigDir, { recursive: true });
    const filePath = resolve(this.kubeconfigDir, `${clusterName}.yaml`);
    await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
    return filePath;
  }
}
