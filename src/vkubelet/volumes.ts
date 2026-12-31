import {
  CoreV1Api,
  StorageV1Api,
  type V1PersistentVolume,
  type V1PersistentVolumeClaim,
  type V1Pod,
} from "@kubernetes/client-node";
import { GiB, failed, id, type Client, type Device, type DiskId } from "virtax";

/** The StorageClass whose PVCs vkubelet provisions as Virtax disks (the cluster's default). */
export const STORAGE_CLASS = "virtax";
export const PROVISIONER = "disk.virtax.dev";

function isNotFound(error: unknown): boolean {
  return (error as { code?: number } | undefined)?.code === 404;
}

/** "10Gi", "500Mi", "1G" → whole GiB, at least 1. */
export function diskGiB(quantity: string | undefined): number {
  if (!quantity) return 1;
  const m = /^([0-9.]+)(Ki|Mi|Gi|Ti|k|K|M|G|T)?$/.exec(quantity.trim());
  if (!m) return 1;
  const unit: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  const bytes = Number(m[1]) * (m[2] ? unit[m[2]]! : 1);
  return Math.max(1, Math.ceil(bytes / 2 ** 30));
}

/** A Virtax device name for a pod volume: lowercase letters and digits, unique within the pod. */
export function blockName(index: number): string {
  return `vol${index}`;
}

/**
 * Dynamic provisioning of PersistentVolumeClaims as Virtax disks:
 * - a PVC of the `virtax` StorageClass gets a Virtax disk (labelled with the PVC's uid) and a
 *   PersistentVolume pre-bound to it, which Kubernetes' PV controller then binds;
 * - a released PV of ours (its PVC was deleted) has its disk removed, then the PV;
 * - a pod's PVC volume becomes a block device of its VM, mounted at the volume's mountPath.
 * The disk is found by its labels, not its id, so a fork's copied PVs find the fork's disks.
 */
export class Volumes {
  constructor(
    private readonly client: Client,
    private readonly core: CoreV1Api,
    private readonly storage: StorageV1Api,
    private readonly clusterName: string,
    private readonly log: (line: string) => void,
  ) {}

  async ensureStorageClass(): Promise<void> {
    try {
      await this.storage.readStorageClass({ name: STORAGE_CLASS });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.storage.createStorageClass({
        body: {
          metadata: { name: STORAGE_CLASS, annotations: { "storageclass.kubernetes.io/is-default-class": "true" } },
          provisioner: PROVISIONER,
          reclaimPolicy: "Delete",
          volumeBindingMode: "Immediate",
        },
      });
      this.log(`storage class ${STORAGE_CLASS} (default): PVCs become Virtax disks`);
    }
  }

  private diskLabels(pvc: V1PersistentVolumeClaim): Record<string, string> {
    return {
      "vkube.cluster": this.clusterName,
      "vkube.pvc.uid": pvc.metadata?.uid ?? "",
      "vkube.pvc.namespace": pvc.metadata?.namespace ?? "default",
      "vkube.pvc.name": pvc.metadata?.name ?? "",
    };
  }

  private async diskFor(pvcUid: string): Promise<DiskId | undefined> {
    const disks = await this.client.disk.list({ labels: { "vkube.cluster": this.clusterName, "vkube.pvc.uid": pvcUid } });
    // A snapshot's frozen copies keep the labels; only the live disk can be plugged in.
    return disks.find((d) => !d.frozen)?.id;
  }

  /** One pass: provision pending PVCs, remove released volumes. */
  async reconcile(): Promise<void> {
    const [pvcs, pvs] = await Promise.all([
      this.core.listPersistentVolumeClaimForAllNamespaces(),
      this.core.listPersistentVolume(),
    ]);
    const ours = pvs.items.filter((pv) => pv.spec?.csi?.driver === PROVISIONER);
    const claimed = new Set(ours.map((pv) => pv.spec?.claimRef?.uid));
    for (const pvc of pvcs.items) {
      if (pvc.status?.phase !== "Pending" || pvc.spec?.storageClassName !== STORAGE_CLASS) continue;
      if (pvc.metadata?.deletionTimestamp || claimed.has(pvc.metadata?.uid)) continue;
      await this.provision(pvc);
    }
    for (const pv of ours) {
      if (pv.status?.phase === "Released" && pv.spec?.persistentVolumeReclaimPolicy === "Delete") {
        await this.release(pv);
      }
    }
  }

  private async provision(pvc: V1PersistentVolumeClaim): Promise<void> {
    const uid = pvc.metadata!.uid!;
    const size = diskGiB(pvc.spec?.resources?.requests?.["storage"]);
    let disk = await this.diskFor(uid);
    if (!disk) {
      const name = `${this.clusterName}-pvc-${pvc.metadata!.namespace}-${pvc.metadata!.name}`
        .toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 63).replace(/-+$/, "");
      disk = (await this.client.disk.create({ size: GiB(size), name, labels: this.diskLabels(pvc) }, { wait: true })).id;
    }
    const pv: V1PersistentVolume = {
      metadata: { name: `pvc-${uid}`, annotations: { "pv.kubernetes.io/provisioned-by": PROVISIONER } },
      spec: {
        capacity: { storage: `${size}Gi` },
        accessModes: pvc.spec?.accessModes?.length ? pvc.spec.accessModes : ["ReadWriteOnce"],
        persistentVolumeReclaimPolicy: "Delete",
        storageClassName: STORAGE_CLASS,
        claimRef: { namespace: pvc.metadata!.namespace!, name: pvc.metadata!.name!, uid },
        csi: { driver: PROVISIONER, volumeHandle: uid, fsType: "ext4" },
      },
    };
    try {
      await this.core.createPersistentVolume({ body: pv });
      this.log(`pvc ${pvc.metadata!.namespace}/${pvc.metadata!.name}: Virtax disk ${disk} (${size} GiB)`);
    } catch (error) {
      if ((error as { code?: number }).code !== 409) throw error;
    }
  }

  private async release(pv: V1PersistentVolume): Promise<void> {
    const uid = pv.spec?.csi?.volumeHandle;
    if (uid) {
      const disk = await this.diskFor(uid);
      if (disk) {
        try {
          await this.client.disk.remove(disk);
        } catch (error) {
          // Still plugged into a VM that is going away: try again on a later pass.
          if (failed(error, "conflict")) return;
          if (!failed(error, "missing")) throw error;
        }
      }
    }
    await this.core.deletePersistentVolume({ name: pv.metadata!.name! }).catch((error) => {
      if (!isNotFound(error)) throw error;
    });
    this.log(`pv ${pv.metadata!.name}: released, its Virtax disk removed`);
  }

  /**
   * The block devices a pod's PVC volumes need, or why they aren't ready yet
   * (the PVC isn't bound, or its disk isn't there).
   */
  async devicesFor(pod: V1Pod): Promise<{ devices: Device[] } | { waiting: string }> {
    const devices: Device[] = [];
    const container = pod.spec?.containers[0];
    const volumes = new Map((pod.spec?.volumes ?? []).map((v) => [v.name, v]));
    let index = 0;
    for (const mount of container?.volumeMounts ?? []) {
      const claim = volumes.get(mount.name)?.persistentVolumeClaim?.claimName;
      if (!claim) continue;
      const namespace = pod.metadata?.namespace ?? "default";
      let pvc: V1PersistentVolumeClaim;
      try {
        pvc = await this.core.readNamespacedPersistentVolumeClaim({ name: claim, namespace });
      } catch (error) {
        if (isNotFound(error)) return { waiting: `persistentvolumeclaim ${claim} not found` };
        throw error;
      }
      if (pvc.status?.phase !== "Bound" || !pvc.spec?.volumeName) return { waiting: `persistentvolumeclaim ${claim} is not bound yet` };
      const pv = await this.core.readPersistentVolume({ name: pvc.spec.volumeName });
      if (pv.spec?.csi?.driver !== PROVISIONER) return { waiting: `volume ${pv.metadata?.name} is not a Virtax disk` };
      const disk = await this.diskFor(pv.spec.csi.volumeHandle);
      if (!disk) return { waiting: `the Virtax disk of ${claim} is missing` };
      devices.push(
        this.client.machine.device.block({ name: blockName(index++), disk: id.disk(disk), mountAt: mount.mountPath }),
      );
    }
    return { devices };
  }
}
