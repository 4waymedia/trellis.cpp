// Write a skeleton into a GLB that has none (the counterpart of rig-templates.ts).
//
// Pure bytes in, bytes out: no DOM and no three.js, so it runs in Studio and in
// Node (a CLI or MCP tool) alike.
//
// "Skeleton only": glTF allows a skin only on meshes that carry JOINTS_0 and
// WEIGHTS_0, so every vertex is given weight 1 on the first joint (the root).
// The model looks and exports exactly as before; real weights come later.
//
// What it adds: one node per joint (translation only, parent-first), a skin
// with their inverse bind matrices, JOINTS_0/WEIGHTS_0 on every primitive,
// and `skin` on every mesh node. Existing bytes in the binary chunk (mesh,
// textures) stay where they are; the new data is appended after them.

import type { Box, RigJoint } from "./rig-templates";

const MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const ARRAY_BUFFER = 34962;
const UNSIGNED_BYTE = 5121;
const FLOAT = 5126;

interface Node {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}
interface Accessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
}
interface Gltf {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: Node[];
  meshes?: { primitives: { attributes: Record<string, number> }[] }[];
  skins?: { joints: number[]; inverseBindMatrices?: number; skeleton?: number; name?: string }[];
  accessors?: Accessor[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
  buffers?: { byteLength: number; uri?: string }[];
}

/** A 4x4 matrix, column-major like glTF. */
type M4 = number[];
const IDENTITY: M4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: M4, b: M4): M4 {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

function translation(x: number, y: number, z: number): M4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

/** A node's local matrix from `matrix` or its translation / rotation / scale. */
function localMatrix(n: Node): M4 {
  if (n.matrix) return [...n.matrix];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

const apply = (m: M4, p: number[]): [number, number, number] => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
];

interface Glb {
  json: Gltf;
  bin: Uint8Array;
  /** Any chunks after BIN, kept as they are. */
  rest: Uint8Array;
}

function readGlb(bytes: Uint8Array): Glb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 2) throw new Error("not a glTF 2.0 binary (.glb)");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) throw new Error("the GLB has no JSON chunk");
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Gltf;
  const binAt = 20 + jsonLength;
  if (bytes.length < binAt + 8 || view.getUint32(binAt + 4, true) !== CHUNK_BIN) throw new Error("the GLB has no binary chunk");
  const binEnd = binAt + 8 + view.getUint32(binAt, true);
  return { json, bin: bytes.slice(binAt + 8, binEnd), rest: bytes.slice(binEnd) };
}

function writeGlb({ json, bin, rest }: Glb): Uint8Array {
  const enc = new TextEncoder();
  let text = JSON.stringify(json);
  while (enc.encode(text).length % 4) text += " ";
  const jsonBytes = enc.encode(text);
  const total = 12 + 8 + jsonBytes.length + 8 + bin.length + rest.length;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, 2, true);
  v.setUint32(8, total, true);
  v.setUint32(12, jsonBytes.length, true);
  v.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  const binAt = 20 + jsonBytes.length;
  v.setUint32(binAt, bin.length, true);
  v.setUint32(binAt + 4, CHUNK_BIN, true);
  out.set(bin, binAt + 8);
  out.set(rest, binAt + 8 + bin.length);
  return out;
}

/** World matrix of every node (scene roots have identity parents). */
function worldMatrices(json: Gltf): M4[] {
  const nodes = json.nodes ?? [];
  const parent = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parent.set(c, i)));
  const cache = new Map<number, M4>();
  const world = (i: number): M4 => {
    const hit = cache.get(i);
    if (hit) return hit;
    const p = parent.get(i);
    const m = mul(p === undefined ? IDENTITY : world(p), localMatrix(nodes[i]));
    cache.set(i, m);
    return m;
  };
  return nodes.map((_, i) => world(i));
}

/** What a model needs before a skeleton can be added, and its bounds for placing one. */
export interface SkeletonTarget {
  /** Bounds of all meshes, in mesh coordinates (where the joints are built). */
  box: Box;
  /** Number of mesh nodes that will be skinned. */
  meshNodes: number;
}

/**
 * Check that a skeleton can be added, and measure the model.
 * @throws when the model already has a skin, has no mesh, or has meshes placed differently
 *         (one skin can only follow meshes that share one transform).
 */
export function skeletonTarget(glb: Uint8Array): SkeletonTarget {
  return inspect(readGlb(glb).json).target;
}

function inspect(json: Gltf): { target: SkeletonTarget; meshNodes: number[]; world: M4 } {
  if (json.skins?.length) throw new Error("this model already has a skeleton");
  const nodes = json.nodes ?? [];
  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined ? [i] : []));
  if (!meshNodes.length) throw new Error("this model has no mesh");
  const worlds = worldMatrices(json);
  const world = worlds[meshNodes[0]];
  for (const i of meshNodes) {
    if (worlds[i].some((v, k) => Math.abs(v - world[k]) > 1e-6)) {
      throw new Error("this model's meshes are placed separately; a skeleton for it isn't supported yet");
    }
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const i of meshNodes) {
    for (const prim of json.meshes?.[nodes[i].mesh!]?.primitives ?? []) {
      const acc = json.accessors?.[prim.attributes.POSITION];
      if (!acc?.min || !acc.max) throw new Error("a mesh has no position bounds");
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], acc.min[a]);
        max[a] = Math.max(max[a], acc.max[a]);
      }
    }
  }
  if (!Number.isFinite(min[0])) throw new Error("this model has no vertices");
  const box: Box = { min: min as Box["min"], max: max as Box["max"] };
  return { target: { box, meshNodes: meshNodes.length }, meshNodes, world };
}

/** Append bytes to the binary chunk at a 4-byte boundary; returns their offset. */
function append(parts: Uint8Array[], length: { n: number }, data: Uint8Array): number {
  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const at = length.n + pad;
  parts.push(data);
  length.n = at + data.length;
  return at;
}

/**
 * Add a skeleton to a GLB that has none.
 *
 * @param glb    The model (not modified).
 * @param build  Makes the joints for the model's bounds, e.g. `(box) => buildRig(options, box)`.
 * @returns      A new GLB with the skeleton, every vertex bound to the first joint.
 */
export function addSkeleton(glb: Uint8Array, build: (box: Box) => RigJoint[]): Uint8Array {
  const file = readGlb(glb);
  const json = file.json;
  if (json.buffers?.[0]?.uri !== undefined) throw new Error("the GLB's first buffer isn't its binary chunk");
  const { target, meshNodes, world } = inspect(json);
  const joints = build(target.box);
  if (!joints.length) throw new Error("the rig has no joints");
  if (joints.length > 255) throw new Error("rigs are limited to 255 joints");
  joints.forEach((j, i) => {
    if (j.parent >= i) throw new Error(`joint "${j.name}" is listed before its parent`);
  });

  // Joint world positions: the joints were built in mesh coordinates.
  const at = joints.map((j) => apply(world, j.position));
  json.nodes ??= [];
  const first = json.nodes.length;
  joints.forEach((j, i) => {
    const p = at[i];
    const q = j.parent >= 0 ? at[j.parent] : [0, 0, 0];
    json.nodes!.push({ name: j.name, translation: [p[0] - q[0], p[1] - q[1], p[2] - q[2]] });
  });
  joints.forEach((j, i) => {
    if (j.parent < 0) return;
    const parent = json.nodes![first + j.parent];
    (parent.children ??= []).push(first + i);
  });
  const scene = (json.scenes ??= [{}])[json.scene ?? 0] ?? json.scenes[0];
  scene.nodes ??= [];
  joints.forEach((j, i) => {
    if (j.parent < 0) scene.nodes!.push(first + i);
  });

  // Binary data: inverse bind matrices, then joints (all 0) and weights (1, 0, 0, 0) per vertex.
  // A skinned vertex is placed by jointWorld x IBM; IBM = inv(jointWorld) x meshWorld keeps
  // every vertex exactly where the mesh node put it.
  const parts: Uint8Array[] = [file.bin];
  const length = { n: file.bin.length };
  const ibm = new Float32Array(joints.length * 16);
  at.forEach((p, i) => ibm.set(mul(translation(-p[0], -p[1], -p[2]), world), i * 16));
  json.bufferViews ??= [];
  json.accessors ??= [];
  const ibmView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, new Uint8Array(ibm.buffer)), byteLength: ibm.byteLength }) - 1;
  const ibmAccessor = json.accessors.push({ bufferView: ibmView, componentType: FLOAT, count: joints.length, type: "MAT4" }) - 1;

  const positions = new Set<number>();
  for (const i of meshNodes) for (const prim of json.meshes![json.nodes[i].mesh!].primitives) positions.add(prim.attributes.POSITION);
  const maxCount = Math.max(...[...positions].map((p) => json.accessors![p].count));
  const weights = new Uint8Array(maxCount * 4);
  for (let v = 0; v < maxCount; v++) weights[v * 4] = 255;
  const jointsView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, new Uint8Array(maxCount * 4)), byteLength: maxCount * 4, target: ARRAY_BUFFER }) - 1;
  const weightsView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, weights), byteLength: maxCount * 4, target: ARRAY_BUFFER }) - 1;
  const skinAttrs = new Map<number, { JOINTS_0: number; WEIGHTS_0: number }>();
  for (const p of positions) {
    const count = json.accessors[p].count;
    skinAttrs.set(p, {
      JOINTS_0: json.accessors.push({ bufferView: jointsView, componentType: UNSIGNED_BYTE, count, type: "VEC4" }) - 1,
      WEIGHTS_0: json.accessors.push({ bufferView: weightsView, componentType: UNSIGNED_BYTE, normalized: true, count, type: "VEC4" }) - 1,
    });
  }

  const skin = (json.skins ??= []).push({
    name: "Armature",
    joints: joints.map((_, i) => first + i),
    inverseBindMatrices: ibmAccessor,
    skeleton: first,
  }) - 1;
  for (const i of meshNodes) {
    const node = json.nodes[i];
    node.skin = skin;
    for (const prim of json.meshes![node.mesh!].primitives) Object.assign(prim.attributes, skinAttrs.get(prim.attributes.POSITION));
  }

  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const bin = new Uint8Array(length.n + pad);
  let o = 0;
  for (const part of parts) {
    bin.set(part, o);
    o += part.length;
  }
  (json.buffers ??= [{ byteLength: 0 }])[0].byteLength = bin.length;
  return writeGlb({ json, bin, rest: file.rest });
}
