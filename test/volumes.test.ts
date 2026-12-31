import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { blockName, diskGiB } from "../src/vkubelet/volumes.js";

describe("PVC → Virtax disk", () => {
  it("sizes disks in whole GiB, at least 1", () => {
    assert.equal(diskGiB("10Gi"), 10);
    assert.equal(diskGiB("100Mi"), 1);
    assert.equal(diskGiB("1500Mi"), 2);
    assert.equal(diskGiB("5G"), 5);
    assert.equal(diskGiB(undefined), 1);
    assert.equal(diskGiB("garbage"), 1);
  });

  it("names a pod's volume devices uniquely", () => {
    assert.notEqual(blockName(0), blockName(1));
    assert.match(blockName(3), /^[a-z0-9]+$/);
  });
});
