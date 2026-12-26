// The commands, shared by the CLI (cli.ts) and the MCP server (mcp.ts).
// Each reads a GLB from disk, runs the pure code in app/src/rig-glb.ts and
// writes a new file; results are plain objects, ready to print or return as JSON.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { addSkeleton, assignWeights, autoWeights, moveJoint, readRig, type RigInfo } from "../../../app/src/rig-glb";
import { buildRig, defaultOptions } from "../../../app/src/rig-templates";
import { KINDS, OPTION_SPECS, flagOf, parseRigOptions } from "./options";

type V3 = [number, number, number];
const round = (v: number) => Math.round(v * 1e5) / 1e5;
const r3 = (v: number[]): V3 => [round(v[0]), round(v[1]), round(v[2])];

function readGlbFile(path: string): Uint8Array {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`file not found: ${full}`);
  return new Uint8Array(readFileSync(full));
}

/**
 * Where to write. Never over the input unless inPlace; never over another existing file unless overwrite.
 * @param fallback Used when no output is given, e.g. "<input>_rig.glb".
 */
function outputPath(input: string, output: string | undefined, fallback: string | undefined, inPlace: boolean, overwrite: boolean): string {
  const src = resolve(input);
  if (inPlace) {
    if (output && resolve(output) !== src) throw new Error("give either an output path or in-place, not both");
    return src;
  }
  const out = output ? resolve(output) : fallback;
  if (!out) throw new Error("give an output path, or use in-place to update the input file");
  if (out === src) throw new Error("the output is the input file; use in-place to update it");
  if (existsSync(out) && !overwrite) throw new Error(`${out} already exists; use overwrite to replace it`);
  return out;
}

const withSuffix = (path: string, suffix: string) => {
  const full = resolve(path);
  return join(dirname(full), `${basename(full, extname(full))}${suffix}.glb`);
};

/** The rig kinds, their options (with ranges) and defaults. */
export function templates() {
  return KINDS.map((kind) => ({
    kind,
    defaults: defaultOptions(kind),
    options: OPTION_SPECS.filter((s) => s.kinds.includes(kind)).map((s) => {
      const { kinds: _k, perKind, ...rest } = s as typeof s & { perKind?: Record<string, unknown> };
      const range = perKind?.[kind];
      return {
        ...rest,
        flag: `--${flagOf(s.key)}`,
        ...(range ? (s.type === "enum" ? { values: range } : { min: (range as number[])[0], max: (range as number[])[1] }) : {}),
      };
    }),
  }));
}

/** Joints, hierarchy, positions and weighted vertex counts of a GLB's skeleton. */
export function info(path: string): RigInfo & { file: string } {
  const r = readRig(readGlbFile(path));
  return {
    file: resolve(path),
    ...r,
    box: { min: r3(r.box.min), max: r3(r.box.max) },
    joints: r.joints.map((j) => ({ ...j, position: r3(j.position) })),
  };
}

export interface AddArgs {
  input: string;
  kind: string;
  options?: Record<string, unknown>;
  output?: string;
  overwrite?: boolean;
}

/** Add a default skeleton to a model that has none; writes <input>_rig.glb unless told otherwise. */
export function add(a: AddArgs) {
  const options = parseRigOptions(a.kind, a.options ?? {});
  const src = readGlbFile(a.input);
  const out = outputPath(a.input, a.output, withSuffix(a.input, "_rig"), false, !!a.overwrite);
  const glb = addSkeleton(src, (box) => buildRig(options, box));
  writeFileSync(out, glb);
  const r = readRig(glb);
  return {
    output: out,
    options,
    joints: r.joints.map((j) => ({ name: j.name, parent: j.parent >= 0 ? r.joints[j.parent].name : null, position: r3(j.position) })),
    note: "Skeleton only: every vertex follows the root joint until weights are added. Fit the joints with move, or in Trellis Studio's Rig view.",
  };
}

export interface MoveArgs {
  input: string;
  joint: string;
  by?: number[];
  to?: number[];
  /** Children go along (default); false leaves them where they are. */
  children?: boolean;
  output?: string;
  inPlace?: boolean;
  overwrite?: boolean;
}

/** Move one joint (and by default its children) without moving the mesh. */
export function move(a: MoveArgs) {
  if (!!a.by === !!a.to) throw new Error("give exactly one of by (an offset) or to (a position)");
  const out = outputPath(a.input, a.output, undefined, !!a.inPlace, !!a.overwrite);
  const r = moveJoint(readGlbFile(a.input), a.joint, a.by ? { by: a.by } : { to: a.to! }, a.children !== false);
  writeFileSync(out, r.glb);
  return { output: out, joint: a.joint, from: r3(r.from), to: r3(r.to), moved: r.moved };
}

export interface WeightsArgs {
  input: string;
  /** "geodesic" (default: measured through the body) or "distance" (straight line). */
  method?: string;
  output?: string;
  inPlace?: boolean;
  overwrite?: boolean;
}

/**
 * Weight every vertex from the skeleton as it stands (rig-glb.ts autoWeights): each vertex is shared
 * among its nearest bones. Run it after the joints are fitted; it replaces the current weights.
 */
export function weights(a: WeightsArgs) {
  const out = outputPath(a.input, a.output, undefined, !!a.inPlace, !!a.overwrite);
  const method = a.method ?? "geodesic";
  if (method !== "geodesic" && method !== "distance") throw new Error("method must be geodesic or distance");
  const r = autoWeights(readGlbFile(a.input), method);
  writeFileSync(out, r.glb);
  return {
    output: out,
    method,
    vertices: r.vertices,
    joints: r.joints.filter((j) => j.vertices > 0),
    unweighted: r.joints.filter((j) => j.vertices === 0).map((j) => j.name),
    skipped: r.skipped,
    note: "Joints in `unweighted` move no vertices: usually they sit outside the mesh (move them in, then run weights again) or are end bones.",
  };
}

export interface AssignArgs {
  input: string;
  joint: string;
  /** Corners of an axis-aligned box in scene coordinates (as info reports positions). */
  min: number[];
  max: number[];
  /** Smooth edge: blend reach beyond the box, as a fraction of the model's size (0-0.2; default 0 = hard). */
  smooth?: number;
  output?: string;
  inPlace?: boolean;
  overwrite?: boolean;
}

/** Everything inside a box follows one joint 100% (e.g. a staff to the hand that holds it). */
export function assign(a: AssignArgs) {
  if (a.min?.length !== 3 || a.max?.length !== 3) throw new Error("the box needs min and max, three numbers each");
  const out = outputPath(a.input, a.output, undefined, !!a.inPlace, !!a.overwrite);
  const r = assignWeights(readGlbFile(a.input), a.joint, { box: { min: a.min, max: a.max } }, a.smooth ?? 0);
  if (!r.vertices) throw new Error("no vertices in that box (positions are in scene units; see info for the model's box)");
  writeFileSync(out, r.glb);
  return { output: out, joint: r.joint, vertices: r.vertices, blended: r.blended };
}

/** "x,y,z" → three numbers. */
export function parseVec(text: string, what: string): number[] {
  const v = text.split(/[,\s]+/).filter(Boolean).map(Number);
  if (v.length !== 3 || v.some((n) => !Number.isFinite(n))) throw new Error(`${what} needs three numbers like 0,-0.05,0`);
  return v;
}
