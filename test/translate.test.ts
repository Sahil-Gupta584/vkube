import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { V1Pod } from "@kubernetes/client-node";
import {
  machineMemory,
  machineName,
  parseCpu,
  parseMemory,
  planMachine,
  podStatusFor,
  referencedObjects,
} from "../src/vkubelet/translate.js";

const MiB = 1024 ** 2;

function pod(over: Partial<V1Pod["spec"]> = {}): V1Pod {
  return {
    metadata: { name: "web-7d9f", namespace: "default", uid: "u-1", labels: { app: "web" } },
    spec: { containers: [{ name: "nginx", image: "nginx:1.27" }], ...over },
  };
}

describe("pod → Virtax machine", () => {
  it("parses Kubernetes quantities", () => {
    assert.equal(parseCpu("500m"), 1);
    assert.equal(parseCpu("2"), 2);
    assert.equal(parseCpu("2500m"), 3);
    assert.equal(parseCpu(undefined), 1);
    assert.equal(parseMemory("256Mi"), 256 * MiB);
    assert.equal(parseMemory("1Gi"), 1024 * MiB);
    assert.equal(parseMemory("500M"), 500e6);
    assert.equal(parseMemory("nonsense"), undefined);
  });

  it("rounds memory to Virtax's 128 MiB steps, at least 512 MiB", () => {
    assert.equal(machineMemory(undefined), 512 * MiB);
    assert.equal(machineMemory(100 * MiB), 512 * MiB);
    assert.equal(machineMemory(600 * MiB), 640 * MiB);
  });

  it("makes valid machine names", () => {
    assert.equal(machineName("demo", "default", "Web_7d9f.x"), "demo-default-web-7d9f-x");
    assert.ok(machineName("demo", "default", "a".repeat(100)).length <= 63);
  });

  it("maps image, command, args, env, resources and restart policy", () => {
    const p = pod({
      containers: [{
        name: "app",
        image: "python:3.12-alpine",
        command: ["python3"],
        args: ["-m", "http.server"],
        env: [
          { name: "A", value: "1" },
          { name: "NODE", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
        ],
        resources: { limits: { cpu: "1500m", memory: "1Gi" } },
      }],
      restartPolicy: "OnFailure",
    });
    const r = planMachine(p, "demo", "virtax");
    assert.ok("plan" in r);
    assert.equal(r.plan.image, "python:3.12-alpine");
    assert.deepEqual(r.plan.command, ["python3"]);
    assert.deepEqual(r.plan.args, ["-m", "http.server"]);
    assert.deepEqual(r.plan.env, { A: "1", NODE: "virtax" });
    assert.equal(r.plan.cpus, 2);
    assert.equal(r.plan.memoryBytes, 1024 * MiB);
    assert.equal(r.plan.whenItEnds, "restart-on-failure");
    assert.equal(r.plan.labels["vkube.pod.uid"], "u-1");
  });

  it("refuses what it can't run yet", () => {
    const two = pod({ containers: [{ name: "a", image: "x" }, { name: "b", image: "y" }] });
    assert.ok("unsupported" in planMachine(two, "demo", "virtax"));
  });

  it("puts Secret and ConfigMap values in the pod's store, as env vars and files", () => {
    const p = pod({
      containers: [{
        name: "a",
        image: "x",
        env: [
          { name: "PASSWORD", valueFrom: { secretKeyRef: { name: "db", key: "password" } } },
          { name: "MODE", valueFrom: { configMapKeyRef: { name: "cfg", key: "mode" } } },
          { name: "OVERRIDE", value: "explicit" },
        ],
        envFrom: [{ configMapRef: { name: "cfg" }, prefix: "CFG_" }, { secretRef: { name: "db" } }],
        volumeMounts: [
          { name: "creds", mountPath: "/etc/creds" },
          { name: "conf", mountPath: "/etc/app/" },
        ],
      }],
      volumes: [
        { name: "creds", secret: { secretName: "db", defaultMode: 0o400 } },
        { name: "conf", configMap: { name: "cfg", items: [{ key: "mode", path: "mode.txt" }] } },
      ],
    });
    const refs = {
      secrets: new Map([["db", { password: "s3cret", OVERRIDE: "from-secret" }]]),
      configMaps: new Map([["cfg", { mode: "fast" }]]),
    };
    const r = planMachine(p, "demo", "virtax", refs);
    assert.ok("plan" in r);
    const { env, secretEnv, files, store } = r.plan;
    assert.equal(env["MODE"], "fast");
    assert.equal(env["CFG_mode"], "fast");
    assert.equal(env["OVERRIDE"], "explicit");
    assert.equal(secretEnv["OVERRIDE"], undefined, "an explicit env entry wins over envFrom");
    assert.equal(store[secretEnv["PASSWORD"]!], "s3cret");
    assert.equal(store[secretEnv["password"]!], "s3cret");
    assert.ok(!Object.values(env).includes("s3cret"), "secret values never go into plain env");
    const byPath = new Map(files.map((f) => [f.path, f]));
    assert.equal(store[byPath.get("/etc/creds/password")!.storeKey], "s3cret");
    assert.equal(byPath.get("/etc/creds/password")!.mode, 0o400);
    assert.equal(store[byPath.get("/etc/app/mode.txt")!.storeKey], "fast");
    assert.equal(byPath.get("/etc/app/mode.txt")!.mode, 0o644);
    assert.equal(Object.values(store).filter((v) => v === "s3cret").length, 1, "one store key per Secret key");
  });

  it("reports a missing Secret or ConfigMap, and skips optional ones", () => {
    const need = pod({ containers: [{ name: "a", image: "x", env: [{ name: "P", valueFrom: { secretKeyRef: { name: "nope", key: "k" } } }] }] });
    const r = planMachine(need, "demo", "virtax");
    assert.ok("missing" in r && r.missing.includes("nope"));
    const optional = pod({ containers: [{ name: "a", image: "x", env: [{ name: "P", valueFrom: { secretKeyRef: { name: "nope", key: "k", optional: true } } }] }] });
    assert.ok("plan" in planMachine(optional, "demo", "virtax"));
  });

  it("lists the Secrets and ConfigMaps a pod refers to", () => {
    const p = pod({
      containers: [{ name: "a", image: "x", envFrom: [{ secretRef: { name: "s1" } }], env: [{ name: "C", valueFrom: { configMapKeyRef: { name: "c1", key: "k" } } }] }],
      volumes: [{ name: "v", secret: { secretName: "s2" } }, { name: "w", configMap: { name: "c2" } }],
    });
    const refs = referencedObjects(p);
    assert.deepEqual([...refs.secrets].sort(), ["s1", "s2"]);
    assert.deepEqual([...refs.configMaps].sort(), ["c1", "c2"]);
  });

  it("reports Pending while there is no machine, Running with the machine's IP", () => {
    const p = pod();
    assert.equal(podStatusFor(p, undefined, "10.0.0.1").phase, "Pending");
    const running = {
      id: "mch_1",
      kind: "oci",
      phase: "running",
      devices: [{ kind: "net", name: "eth0", ip: "10.192.0.9" }],
    } as never;
    const s = podStatusFor(p, running, "10.0.0.1");
    assert.equal(s.phase, "Running");
    assert.equal(s.podIP, "10.192.0.9");
    assert.equal(s.containerStatuses?.[0]?.ready, true);
  });

  it("reports Succeeded or Failed from the exit code of a stopped machine", () => {
    const stopped = (code: number) => ({ id: "mch_1", kind: "oci", phase: "stopped", devices: [], ended: { code } }) as never;
    assert.equal(podStatusFor(pod(), stopped(0), "h").phase, "Succeeded");
    const failedStatus = podStatusFor(pod(), stopped(3), "h");
    assert.equal(failedStatus.phase, "Failed");
    assert.equal(failedStatus.containerStatuses?.[0]?.state?.terminated?.exitCode, 3);
  });
});
