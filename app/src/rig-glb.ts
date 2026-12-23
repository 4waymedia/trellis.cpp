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

// ---- reading and moving the joints of a rigged GLB (no three.js; used by tools/trellis-rig) ----

/** One joint of a GLB's skin, as `readRig` reports it. */
export interface RigInfoJoint {
  name: string;
  /** Index of the parent joint in the same list, or -1. */
  parent: number;
  /** Position in the scene. */
  position: [number, number, number];
  /** Vertices with any weight on this joint. 0 = moving or turning it alone moves nothing. */
  vertices: number;
}

export interface RigInfo {
  /** Skins in the file; the joints below are from the first one. 0 = no skeleton. */
  skins: number;
  joints: RigInfoJoint[];
  /** Vertices in the meshes that use the first skin. */
  vertices: number;
  box: Box;
}

function invert(m: M4): M4 {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-20) throw new Error("a joint's matrix can't be inverted (zero scale?)");
  const d = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ];
}

/** A direction (no translation) through a matrix's 3x3 part. */
const turn = (m: M4, v: number[]): [number, number, number] => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
];

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** An accessor's values, one array per element; normalized integers come back as 0..1. */
function readAccessor(json: Gltf, bin: Uint8Array, index: number): number[][] {
  const acc = json.accessors?.[index];
  if (!acc || acc.bufferView === undefined) return [];
  const bv = json.bufferViews![acc.bufferView];
  if (bv.buffer !== 0) throw new Error("accessor data outside the GLB's binary chunk isn't supported");
  const n = COMPONENTS[acc.type];
  const size = SIZES[acc.componentType];
  const stride = bv.byteStride ?? n * size;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const max = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535, 5125: 1 }[acc.componentType as 5120] ?? 1;
  const get = (o: number): number => {
    switch (acc.componentType) {
      case 5120: return view.getInt8(o);
      case 5121: return view.getUint8(o);
      case 5122: return view.getInt16(o, true);
      case 5123: return view.getUint16(o, true);
      case 5125: return view.getUint32(o, true);
      default: return view.getFloat32(o, true);
    }
  };
  const out: number[][] = [];
  for (let i = 0; i < acc.count; i++) {
    const row: number[] = [];
    for (let c = 0; c < n; c++) {
      const v = get(base + i * stride + c * size);
      row.push(acc.normalized ? Math.max(v / max, -1) : v);
    }
    out.push(row);
  }
  return out;
}

/** Report the first skin's joints: names, hierarchy, positions and how many vertices each one moves. */
export function readRig(glb: Uint8Array): RigInfo {
  const { json, bin } = readGlb(glb);
  const skins = json.skins ?? [];
  const nodes = json.nodes ?? [];
  const worlds = worldMatrices(json);
  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined ? [i] : []));
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const i of meshNodes) {
    for (const prim of json.meshes?.[nodes[i].mesh!]?.primitives ?? []) {
      const acc = json.accessors?.[prim.attributes.POSITION];
      if (!acc?.min || !acc.max) continue;
      // Corners through the node's transform, so the box is in scene coordinates.
      for (let k = 0; k < 8; k++) {
        const p = apply(worlds[i], [k & 1 ? acc.max[0] : acc.min[0], k & 2 ? acc.max[1] : acc.min[1], k & 4 ? acc.max[2] : acc.min[2]]);
        for (let a = 0; a < 3; a++) {
          min[a] = Math.min(min[a], p[a]);
          max[a] = Math.max(max[a], p[a]);
        }
      }
    }
  }
  const box: Box = { min: min as Box["min"], max: max as Box["max"] };
  if (!skins.length) return { skins: 0, joints: [], vertices: 0, box };

  const skin = skins[0];
  const slot = new Map(skin.joints.map((node, i) => [node, i]));
  const parentOf = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)));
  const jointParent = (node: number): number => {
    for (let p = parentOf.get(node); p !== undefined; p = parentOf.get(p)) if (slot.has(p)) return slot.get(p)!;
    return -1;
  };
  const counts = new Array(skin.joints.length).fill(0);
  let vertices = 0;
  const seen = new Set<number>();
  for (const i of meshNodes) {
    if (nodes[i].skin !== 0) continue;
    for (const prim of json.meshes![nodes[i].mesh!].primitives) {
      const j = prim.attributes.JOINTS_0;
      const w = prim.attributes.WEIGHTS_0;
      if (j === undefined || w === undefined || seen.has(j)) continue;
      seen.add(j);
      const js = readAccessor(json, bin, j);
      const ws = readAccessor(json, bin, w);
      vertices += js.length;
      js.forEach((row, v) => {
        const hit = new Set<number>();
        row.forEach((joint, c) => {
          if (ws[v][c] > 1e-4) hit.add(joint);
        });
        hit.forEach((joint) => counts[joint]++);
      });
    }
  }
  return {
    skins: skins.length,
    vertices,
    box,
    joints: skin.joints.map((node, i) => {
      const m = worlds[node];
      return { name: nodes[node].name ?? `joint ${i}`, parent: jointParent(node), position: [m[12], m[13], m[14]], vertices: counts[i] };
    }),
  };
}

export interface MoveResult {
  glb: Uint8Array;
  from: [number, number, number];
  to: [number, number, number];
  /** Every joint whose position changed (the joint, plus its children unless they stayed). */
  moved: string[];
}

/**
 * Move a joint without moving the mesh: the same edit as dragging it in Studio's Rig view.
 *
 * Its children go along (default) or stay where they are. Each moved joint's
 * world matrix B becomes T(d) x B, and its inverse bind matrix becomes
 * inv(B) x T(-d) x B x IBM, so B' x IBM' = B x IBM and every vertex stays put.
 *
 * @param target `{ by: [dx, dy, dz] }` in scene units, or `{ to: [x, y, z] }` in the scene.
 * @throws when the joint isn't found or its name is used twice.
 */
export function moveJoint(
  glb: Uint8Array,
  joint: string,
  target: { by: number[] } | { to: number[] },
  withChildren = true,
): MoveResult {
  const file = readGlb(glb);
  const { json, bin } = file;
  const nodes = json.nodes ?? [];
  const skins = json.skins ?? [];
  const jointNodes = new Set(skins.flatMap((s) => s.joints));
  const matches = [...jointNodes].filter((i) => nodes[i].name === joint);
  if (!matches.length) throw new Error(`no joint named "${joint}"`);
  if (matches.length > 1) throw new Error(`more than one joint is named "${joint}"`);
  const index = matches[0];
  const worlds = worldMatrices(json);
  const parentOf = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)));

  const B = worlds[index];
  const from: [number, number, number] = [B[12], B[13], B[14]];
  const d = "to" in target ? target.to.map((v, a) => v - from[a]) : [...target.by];
  if (d.length !== 3 || d.some((v) => !Number.isFinite(v))) throw new Error("the move needs three numbers (x, y, z)");

  // The joint's local translation changes by d seen from its parent.
  const shift = (node: Node, local: number[]) => {
    if (node.matrix) {
      for (let a = 0; a < 3; a++) node.matrix[12 + a] += local[a];
    } else {
      const t = node.translation ?? [0, 0, 0];
      node.translation = [t[0] + local[0], t[1] + local[1], t[2] + local[2]];
    }
  };
  const parent = parentOf.get(index);
  shift(nodes[index], parent === undefined ? d : turn(invert(worlds[parent]), d));

  // Which joints end up somewhere else.
  const affected: number[] = [index];
  if (withChildren) {
    const stack = [...(nodes[index].children ?? [])];
    while (stack.length) {
      const c = stack.pop()!;
      if (jointNodes.has(c)) affected.push(c);
      stack.push(...(nodes[c].children ?? []));
    }
  } else {
    // Children keep their world place: their local translation takes the opposite shift.
    const back = turn(invert(B), d).map((v) => -v);
    for (const c of nodes[index].children ?? []) shift(nodes[c], back);
  }

  // Inverse bind matrices of the affected joints, in every skin that uses them (each matrix once).
  const done = new Set<string>();
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  for (const skin of skins) {
    if (skin.inverseBindMatrices === undefined) continue;
    const acc = json.accessors![skin.inverseBindMatrices];
    const bv = acc.bufferView !== undefined ? json.bufferViews![acc.bufferView] : undefined;
    if (!bv || bv.buffer !== 0 || acc.componentType !== FLOAT || acc.type !== "MAT4") {
      throw new Error("the file's inverse bind matrices can't be edited");
    }
    const stride = bv.byteStride ?? 64;
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    skin.joints.forEach((node, i) => {
      const key = `${skin.inverseBindMatrices}:${i}`;
      if (!affected.includes(node) || done.has(key)) return;
      done.add(key);
      const Bk = worlds[node];
      const fix = mul(invert(Bk), mul(translation(-d[0], -d[1], -d[2]), Bk));
      const at = start + i * stride;
      const ibm: M4 = [];
      for (let c = 0; c < 16; c++) ibm.push(view.getFloat32(at + c * 4, true));
      mul(fix, ibm).forEach((v, c) => view.setFloat32(at + c * 4, v, true));
    });
  }

  return {
    glb: writeGlb(file),
    from,
    to: [from[0] + d[0], from[1] + d[1], from[2] + d[2]],
    moved: affected.map((i) => nodes[i].name ?? `node ${i}`),
  };
}

/**
 * For every skin, every joint's world matrix times its inverse bind matrix.
 * These decide where each vertex sits at rest, so an edit that leaves them
 * unchanged leaves the mesh where it was (tools/trellis-rig tests use this).
 */
export function skinMatrices(glb: Uint8Array): number[][][] {
  const { json, bin } = readGlb(glb);
  const worlds = worldMatrices(json);
  return (json.skins ?? []).map((skin) => {
    const ibms = skin.inverseBindMatrices !== undefined ? readAccessor(json, bin, skin.inverseBindMatrices) : [];
    return skin.joints.map((node, i) => mul(worlds[node], ibms[i] ?? IDENTITY));
  });
}
