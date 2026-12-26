// Smoke test: no model files needed. Builds a small box-shaped GLB, then runs
// add / info / move through the same functions the CLI and MCP server use, and
// checks the one rule every edit must keep: the mesh stays where it was.
//   npm test

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skinMatrices } from "../../../app/src/rig-glb";
import { add, assign, info, move, templates, weights } from "../src/commands";
import { writeFileSync } from "node:fs";

/** A 1 x 2 x 0.6 box (8 vertices, 12 triangles) standing on the ground, as a GLB. */
function boxGlb(): Uint8Array {
  const [x, y, z] = [0.5, 2, 0.3];
  const pos = new Float32Array([-x, 0, -z, x, 0, -z, x, y, -z, -x, y, -z, -x, 0, z, x, 0, z, x, y, z, -x, y, z]);
  const idx = new Uint16Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]);
  const bin = new Uint8Array(96 + 72);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(idx.buffer), 96);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-x, 0, -z], max: [x, y, z] },
      { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 96 }, { buffer: 0, byteOffset: 96, byteLength: 72 }],
    buffers: [{ byteLength: bin.length }],
  };
  let text = JSON.stringify(json);
  while (text.length % 4) text += " ";
  const out = new Uint8Array(12 + 8 + text.length + 8 + bin.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.length, true);
  v.setUint32(12, text.length, true); v.setUint32(16, 0x4e4f534a, true);
  out.set(new TextEncoder().encode(text), 20);
  v.setUint32(20 + text.length, bin.length, true); v.setUint32(24 + text.length, 0x004e4942, true);
  out.set(bin, 28 + text.length);
  return out;
}

const maxDiff = (a: number[][][], b: number[][][]) =>
  Math.max(...a.flatMap((skin, s) => skin.flatMap((m, j) => m.map((v, k) => Math.abs(v - b[s][j][k])))));
const close = (a: number[], b: number[], eps = 1e-4) => a.every((v, i) => Math.abs(v - b[i]) < eps);

const dir = mkdtempSync(join(tmpdir(), "trellis-rig-"));
const box = join(dir, "box.glb");
writeFileSync(box, boxGlb());
let checks = 0;
const ok = (what: string) => { checks++; console.log(`ok  ${what}`); };

assert.equal(info(box).skins, 0); ok("info: plain model has no skeleton");
assert.equal(templates().length, 4); ok("templates: four kinds");

// add: every kind
for (const kind of ["humanoid", "quadruped", "chain", "single"]) {
  const r = add({ input: box, kind, output: join(dir, `${kind}.glb`) });
  const i = info(r.output);
  assert.equal(i.skins, 1);
  assert.equal(i.joints.length, r.joints.length);
  assert.equal(i.joints[0].vertices, 8, "every vertex on the root joint");
  assert.ok(maxDiff(skinMatrices(readFileSync(r.output)), [[...i.joints.map(() => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])]]) < 1e-5);
  ok(`add ${kind}: ${i.joints.length} joints, mesh at rest unchanged`);
}

// add: the reaper setup, with options as CLI strings
const reaper = add({ input: box, kind: "humanoid", output: join(dir, "reaper.glb"),
  options: { body: "chibi", hand: "fingers", fingers: "3", thumb: "on", foot: "shoe" } });
const names = reaper.joints.map((j) => j.name);
assert.ok(names.includes("ring_03_l") && !names.includes("pinky_01_l") && names.includes("thumb_03_r") && names.includes("ball_l"));
ok("add humanoid: 3 fingers + thumb, shoe feet");

// add: refusals
assert.throws(() => add({ input: reaper.output, kind: "single", output: join(dir, "x.glb") }), /already has a skeleton/);
assert.throws(() => add({ input: box, kind: "humanoid", output: reaper.output }), /already exists/);
assert.throws(() => add({ input: box, kind: "quadruped", options: { naming: "mixamo" }, output: join(dir, "y.glb") }), /must be one of/);
assert.throws(() => add({ input: box, kind: "chain", options: { fingers: 3 }, output: join(dir, "z.glb") }), /doesn't apply/);
ok("add: refuses a rigged model, an existing output and bad options");

// move: with children (default) and alone; the mesh must not move either way
const before = skinMatrices(readFileSync(reaper.output));
const hand = info(reaper.output).joints.find((j) => j.name === "hand_l")!;
const finger = info(reaper.output).joints.find((j) => j.name === "index_01_l")!;
const m1 = move({ input: reaper.output, joint: "hand_l", by: [0, -0.1, 0.05], output: join(dir, "moved.glb") });
let after = info(m1.output);
assert.ok(close(after.joints.find((j) => j.name === "hand_l")!.position, [hand.position[0], hand.position[1] - 0.1, hand.position[2] + 0.05]));
assert.ok(close(after.joints.find((j) => j.name === "index_01_l")!.position, [finger.position[0], finger.position[1] - 0.1, finger.position[2] + 0.05]));
assert.ok(maxDiff(skinMatrices(readFileSync(m1.output)), before) < 1e-5);
ok(`move hand_l by: children went along (${m1.moved.length} joints), mesh unchanged`);

const m2 = move({ input: m1.output, joint: "lowerarm_l", to: [0, 1, 0], children: false, inPlace: true });
after = info(m2.output);
assert.ok(close(after.joints.find((j) => j.name === "lowerarm_l")!.position, [0, 1, 0]));
assert.ok(close(after.joints.find((j) => j.name === "hand_l")!.position, [hand.position[0], hand.position[1] - 0.1, hand.position[2] + 0.05]));
assert.ok(maxDiff(skinMatrices(readFileSync(m2.output)), before) < 1e-5);
ok("move lowerarm_l to, alone, in place: children stayed, mesh unchanged");

assert.throws(() => move({ input: m2.output, joint: "nope", by: [0, 0, 0], inPlace: true }), /no joint named/);
assert.throws(() => move({ input: m2.output, joint: "hand_l", by: [0, 0, 0] }), /output path/);
assert.throws(() => move({ input: m2.output, joint: "hand_l", by: [0, 0, 0], to: [0, 0, 0], inPlace: true }), /exactly one/);
ok("move: refuses an unknown joint, a missing output and by + to together");

// weights: the box gets shared among bones, the mesh at rest doesn't move, a second run gives the same file size
const w = weights({ input: m2.output, output: join(dir, "weighted.glb") });
assert.equal(w.vertices, 8);
assert.ok(w.joints.length >= 2, "more than one joint moves vertices");
assert.deepEqual(w.skipped, ["root"]);
assert.ok(maxDiff(skinMatrices(readFileSync(w.output)), before) < 1e-5);
const w2 = weights({ input: w.output, output: join(dir, "weighted2.glb") });
assert.equal(readFileSync(w2.output).length, readFileSync(w.output).length);
ok(`weights: ${w.joints.length} joints share the vertices, root left out, mesh unchanged, file size stable`);

// assign: the top half of the box to the head; everything there follows it fully, mesh unchanged
const a = assign({ input: w.output, joint: "head", min: [-1, 1, -1], max: [1, 3, 1], output: join(dir, "assigned.glb") });
assert.equal(a.vertices, 4);
const ai = info(a.output);
assert.equal(ai.joints.find((j) => j.name === "head")!.vertices >= 4, true);
assert.ok(maxDiff(skinMatrices(readFileSync(a.output)), before) < 1e-5);
assert.throws(() => assign({ input: w.output, joint: "head", min: [5, 5, 5], max: [6, 6, 6], output: join(dir, "none.glb") }), /no vertices/);
ok("assign: box to head, 4 vertices, mesh unchanged; empty box refused");

// smooth edge reaches along the surface: the box's bottom vertices are a 2-unit edge away, beyond the
// widest reach (0.2 x the 2.3-unit diagonal), so none blend; the mesh stays put; smooth > 0.2 is refused.
// (Real blending is covered on dense meshes: 148 / 285 vertices around the dark mage's hand.)
const s = assign({ input: w.output, joint: "head", min: [-1, 1, -1], max: [1, 3, 1], smooth: 0.2, output: join(dir, "smoothed.glb") });
assert.equal(s.vertices, 4);
assert.equal(s.blended, 0);
assert.ok(maxDiff(skinMatrices(readFileSync(s.output)), before) < 1e-5);
assert.throws(() => assign({ input: w.output, joint: "head", min: [-1, 1, -1], max: [1, 3, 1], smooth: 0.5, output: join(dir, "bad.glb") }), /smooth must be/);
ok("assign smooth: reach follows the surface (nothing within it here), mesh unchanged; smooth > 0.2 refused");

console.log(`\n${checks} checks passed`);
