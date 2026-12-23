// Default skeletons ("rig templates") for models that have none.
//
// Pure data, no DOM and no three.js, so the same code can run in Studio and in
// a command-line or MCP tool. buildRig() turns a template and its options into
// a joint list placed inside the model's bounding box; rig-glb.ts writes that
// list into a GLB. The joints are only a starting point: they're meant to be
// fitted to the model afterwards with the Rig view's handles.
//
// Axes follow glTF: +Y up, the model faces +Z, so its left side is +X.
// Every joint is listed after its parent.

export type RigKind = "humanoid" | "quadruped" | "chain" | "single";
export type HumanoidNaming = "ue5" | "mixamo" | "simple";
export type QuadrupedNaming = "ue5" | "simple";
export type ChainDirection = "up" | "down" | "forward" | "back" | "left" | "right";
/**
 * What's below the ankle. The simple types are enough for walking:
 *   none  the foot bone only
 *   shoe  plus one toe bone, for heel-toe roll (shoes, boots, a foot under a robe)
 *   hoof  one hoof bone under the foot
 * and the detailed ones add a toe count (toeCount):
 *   toes  a ball bone plus separate toes (people, apes)
 *   paw   a pad plus short toes (dogs, cats, bears)
 *   claw  a pad plus toes with a claw tip each (raptors, big cats, monsters)
 */
export type FootType = "none" | "shoe" | "hoof" | "toes" | "paw" | "claw";
export const FOOT_TYPES: { value: FootType; label: string; title: string }[] = [
  { value: "none", label: "None", title: "Foot bone only" },
  { value: "shoe", label: "Shoe", title: "One toe bone for heel-toe roll: shoes, boots, robes" },
  { value: "hoof", label: "Hoof", title: "One hoof bone" },
  { value: "toes", label: "Toes", title: "Ball bone plus separate toes" },
  { value: "paw", label: "Paw", title: "Pad plus short toes" },
  { value: "claw", label: "Claw", title: "Pad plus toes with claw tips" },
];
/** Foot types that use a toe count. */
export const footHasToes = (t: FootType) => t === "toes" || t === "paw" || t === "claw";

export interface HumanoidOptions {
  kind: "humanoid";
  naming: HumanoidNaming;
  /** Realistic proportions, or chibi (big head, short legs) like most Reapers characters. */
  body: "realistic" | "chibi";
  /** Where the hands start: arms out to the sides (T) or angled down 45° (A). */
  arms: "a" | "t";
  /** Spine bones between pelvis and neck, 2-5. */
  spine: number;
  /** Neck bones, 1-2. */
  neck: number;
  /** Simple: the hand bone only (open, close, wave as one piece). Fingers: the counts below. */
  hand: "simple" | "fingers";
  /** Fingers per hand besides the thumb, 0-4 (e.g. 3 for a three-fingered reaper). */
  fingers: number;
  thumb: boolean;
  /** Bones in each finger and the thumb, 1-3. */
  fingerBones: number;
  foot: FootType;
  /** Toes per foot for the toes / paw / claw foot types, 1-5. */
  toes: number;
  /** Tail bones, 0 = none. */
  tail: number;
  /** A bone in the right hand for a held prop (staff, weapon). */
  prop: boolean;
}

export interface QuadrupedOptions {
  kind: "quadruped";
  naming: QuadrupedNaming;
  /** Spine bones from pelvis to chest, 2-5. */
  spine: number;
  /** Neck bones, 1-3. */
  neck: number;
  /** Tail bones, 0 = none. */
  tail: number;
  /** All four feet. */
  foot: FootType;
  /** Toes per foot for the toes / paw / claw foot types, 1-5. */
  toes: number;
}

export interface ChainOptions {
  kind: "chain";
  /** Bone names are `<prefix>_01`, `<prefix>_02`, ... */
  prefix: string;
  /** Number of bones, 1-32. */
  bones: number;
  direction: ChainDirection;
}

export interface SingleOptions {
  kind: "single";
  name: string;
}

export type RigOptions = HumanoidOptions | QuadrupedOptions | ChainOptions | SingleOptions;

/** Axis-aligned bounds of the model, in the mesh's own coordinates. */
export interface Box {
  min: [number, number, number];
  max: [number, number, number];
}

/** One joint of a built rig: name, parent (index into the same list, -1 = root) and position. */
export interface RigJoint {
  name: string;
  parent: number;
  position: [number, number, number];
}

export const RIG_KINDS: { value: RigKind; label: string }[] = [
  { value: "humanoid", label: "Humanoid" },
  { value: "quadruped", label: "Quadruped" },
  { value: "chain", label: "Chain" },
  { value: "single", label: "Single bone" },
];

/** Default options for each kind. */
export function defaultOptions(kind: RigKind): RigOptions {
  switch (kind) {
    case "humanoid":
      return { kind, naming: "ue5", body: "realistic", arms: "a", spine: 3, neck: 1, hand: "simple", fingers: 4, thumb: true, fingerBones: 3, foot: "shoe", toes: 5, tail: 0, prop: false };
    case "quadruped":
      return { kind, naming: "ue5", spine: 3, neck: 2, tail: 4, foot: "paw", toes: 4 };
    case "chain":
      return { kind, prefix: "bone", bones: 4, direction: "up" };
    case "single":
      return { kind, name: "root" };
  }
}

type V3 = [number, number, number];
const clampInt = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));
const lerp = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Names for the bones below one ankle. */
interface FootNames {
  ball: string;
  hoof: string;
  toe(k: number): string;
  claw(k: number): string;
}

/**
 * Add the bones below an ankle (see FootType).
 * @param ankle  The foot joint and its position.
 * @param ground Height of the sole.
 * @param length How far the foot reaches forward (+Z) from the ankle.
 * @param width  How far apart the outer toes are.
 * @param inward +1 or -1: which way X points towards the body's centre, so the first toe is the inner one.
 */
function addFoot(
  r: Builder, type: FootType, toeCount: number, names: FootNames,
  ankle: { index: number; at: V3 }, ground: number, length: number, width: number, inward: number,
): void {
  const [x, , z] = ankle.at;
  const count = clampInt(toeCount, 1, 5);
  const spread = (k: number, scale = 1) => (count === 1 ? 0 : inward * scale * width * (0.5 - k / (count - 1)));
  switch (type) {
    case "none":
      return;
    case "hoof":
      r.add(names.hoof, ankle.index, [x, ground, z + 0.25 * length]);
      return;
    case "shoe":
      r.add(names.ball, ankle.index, [x, ground, z + length]);
      return;
    case "toes": {
      const ball = r.add(names.ball, ankle.index, [x, ground, z + length]);
      for (let k = 0; k < count; k++) r.add(names.toe(k + 1), ball, [x + spread(k), ground, z + 1.4 * length]);
      return;
    }
    case "paw":
    case "claw": {
      const pad = r.add(names.ball, ankle.index, [x, ground, z + 0.5 * length]);
      for (let k = 0; k < count; k++) {
        const toe = r.add(names.toe(k + 1), pad, [x + spread(k, 1.2), ground, z + 0.9 * length]);
        if (type === "claw") r.add(names.claw(k + 1), toe, [x + spread(k, 1.4), ground - 0.1 * length, z + 1.35 * length]);
      }
      return;
    }
  }
}

/** Collects joints in parent-first order and hands back each one's index. */
class Builder {
  readonly joints: RigJoint[] = [];
  private names = new Set<string>();
  add(name: string, parent: number, position: V3): number {
    if (this.names.has(name)) throw new Error(`duplicate bone name "${name}"`);
    this.names.add(name);
    this.joints.push({ name, parent, position: [...position] });
    return this.joints.length - 1;
  }
}

/**
 * Build a skeleton for a model with the given bounds.
 * @throws on an empty box or a name that comes out twice (e.g. a chain prefix that is empty).
 */
export function buildRig(options: RigOptions, box: Box): RigJoint[] {
  const size = box.max.map((v, i) => v - box.min[i]) as V3;
  if (!(size[1] > 0)) throw new Error("the model has no height");
  switch (options.kind) {
    case "humanoid":
      return humanoid(options, box, size);
    case "quadruped":
      return quadruped(options, box, size);
    case "chain":
      return chain(options, box, size);
    case "single":
      return single(options, box);
  }
}

// ---- humanoid ----

/** Heights (fractions of the model's height) and widths (fractions of height) per body type. */
const BODY = {
  realistic: { hips: 0.53, knee: 0.28, ankle: 0.045, neck: 0.85, head: 0.89, clavY: 0.82, armX: 0.11, armY: 0.81, legX: 0.085, arm: 0.32, hand: 0.05, finger: 0.022 },
  chibi: { hips: 0.36, knee: 0.19, ankle: 0.05, neck: 0.6, head: 0.66, clavY: 0.58, armX: 0.12, armY: 0.57, legX: 0.08, arm: 0.22, hand: 0.04, finger: 0.018 },
};

const FINGERS = ["thumb", "index", "middle", "ring", "pinky"] as const;
type Finger = (typeof FINGERS)[number];
/** Which fingers a hand with 1-4 fingers gets, from the index finger outwards. */
const HAND_FINGERS: Finger[] = ["index", "middle", "ring", "pinky"];
/** Toe names, big toe first (UE5 follows MetaHuman: bigtoe_01_l, indextoe_01_l, ...). */
const TOES = ["bigtoe", "indextoe", "middletoe", "ringtoe", "littletoe"] as const;

/** Bone names for each naming scheme; `side` is "l" or "r". */
function humanoidName(naming: HumanoidNaming, part: string, side = "", n = 0): string {
  const L = side === "l";
  if (naming === "ue5") {
    const ue: Record<string, string> = {
      root: "root", pelvis: "pelvis", spine: `spine_${pad2(n)}`, neck: `neck_${pad2(n)}`, head: "head",
      clavicle: "clavicle", upperarm: "upperarm", lowerarm: "lowerarm", hand: "hand",
      thigh: "thigh", calf: "calf", foot: "foot", ball: "ball", tail: `tail_${pad2(n)}`, prop: "prop",
      hoof: "hoof", toe: `toe_${pad2(n)}`, claw: `claw_${pad2(n)}`,
    };
    const base = FINGERS.includes(part as Finger) || TOES.includes(part as (typeof TOES)[number]) ? `${part}_${pad2(n)}` : ue[part];
    return side ? `${base}_${side}` : base;
  }
  const Side = side ? (L ? "Left" : "Right") : "";
  if (naming === "mixamo") {
    const mx: Record<string, string> = {
      pelvis: "Hips", spine: n === 1 ? "Spine" : `Spine${n - 1}`, neck: n === 1 ? "Neck" : `Neck${n - 1}`, head: "Head",
      clavicle: "Shoulder", upperarm: "Arm", lowerarm: "ForeArm", hand: "Hand",
      thigh: "UpLeg", calf: "Leg", foot: "Foot", ball: "ToeBase", tail: `Tail${n}`, prop: "HandProp",
    };
    if (part === "toe") return `mixamorig:${Side}Toe${n}`;
    if (part === "claw") return `mixamorig:${Side}Claw${n}`;
    if (part === "hoof") return `mixamorig:${Side}Hoof`;
    const base = FINGERS.includes(part as Finger) ? `Hand${part[0].toUpperCase()}${part.slice(1)}${n}` : mx[part];
    return `mixamorig:${Side}${base}`;
  }
  const simple: Record<string, string> = {
    root: "Root", pelvis: "Hips", spine: `Spine${n}`, neck: `Neck${n}`, head: "Head",
    clavicle: "Shoulder", upperarm: "UpperArm", lowerarm: "LowerArm", hand: "Hand",
    thigh: "UpperLeg", calf: "LowerLeg", foot: "Foot", ball: "Toes", tail: `Tail${n}`, prop: "HandProp",
  };
  if (part === "toe") return `${Side}Toe${n}`;
  if (part === "claw") return `${Side}Claw${n}`;
  if (part === "hoof") return `${Side}Hoof`;
  const base = FINGERS.includes(part as Finger) ? `${part[0].toUpperCase()}${part.slice(1)}${n}` : simple[part];
  return `${Side}${base}`;
}

function humanoid(o: HumanoidOptions, box: Box, size: V3): RigJoint[] {
  const b = BODY[o.body];
  const H = size[1];
  const cx = (box.min[0] + box.max[0]) / 2;
  const cz = (box.min[2] + box.max[2]) / 2;
  const at = (x: number, y: number, z = 0): V3 => [cx + x * H, box.min[1] + y * H, cz + z * H];
  const name = (part: string, side = "", n = 0) => humanoidName(o.naming, part, side, n);
  const spineCount = clampInt(o.spine, 2, 5);
  const neckCount = clampInt(o.neck, 1, 2);
  const fingerCount = o.hand === "fingers" ? clampInt(o.fingers, 0, 4) : 0;
  const fingerBones = clampInt(o.fingerBones, 1, 3);
  const r = new Builder();

  // UE5's mannequin has a root bone on the ground for root motion; Mixamo and Simple start at the hips.
  const root = o.naming === "ue5" ? r.add(name("root"), -1, at(0, 0)) : -1;
  const pelvis = r.add(name("pelvis"), root, at(0, b.hips));
  let parent = pelvis;
  for (let k = 1; k <= spineCount; k++) {
    parent = r.add(name("spine", "", k), parent, at(0, b.hips + ((b.neck - b.hips) * k) / (spineCount + 1), -0.005));
  }
  const chest = parent;
  let neck = chest;
  for (let k = 1; k <= neckCount; k++) {
    neck = r.add(name("neck", "", k), neck, at(0, b.neck + ((b.head - b.neck) * (k - 1)) / neckCount));
  }
  r.add(name("head"), neck, at(0, b.head, 0.01));

  for (const side of ["l", "r"] as const) {
    const s = side === "l" ? 1 : -1; // left = +X
    // Arm
    const clav = r.add(name("clavicle", side), chest, at(s * 0.02, b.clavY, -0.01));
    const shoulder = at(s * b.armX, b.armY);
    const reach = o.arms === "t" ? ([s * b.arm, 0, 0] as V3) : ([s * b.arm * Math.SQRT1_2, -b.arm * Math.SQRT1_2, 0] as V3);
    const hand: V3 = [shoulder[0] + reach[0] * H, shoulder[1] + reach[1] * H, shoulder[2]];
    const elbow = lerp(shoulder, hand, 0.5);
    elbow[2] -= 0.01 * H;
    const upper = r.add(name("upperarm", side), clav, shoulder);
    const lower = r.add(name("lowerarm", side), upper, elbow);
    const handIdx = r.add(name("hand", side), lower, hand);
    // Fingers point on along the forearm; across the palm they fan out along Z.
    const len = Math.hypot(hand[0] - elbow[0], hand[1] - elbow[1], hand[2] - elbow[2]) || 1;
    const d: V3 = [(hand[0] - elbow[0]) / len, (hand[1] - elbow[1]) / len, (hand[2] - elbow[2]) / len];
    const along = (from: V3, t: number, z = 0): V3 => [from[0] + d[0] * t * H, from[1] + d[1] * t * H, from[2] + (d[2] * t + z) * H];
    const fingerChain = (finger: Finger, count: number, start: V3, step: (p: V3) => V3) => {
      let p = start;
      let up = handIdx;
      for (let n = 1; n <= count; n++) {
        up = r.add(name(finger, side, n), up, p);
        p = step(p);
      }
    };
    if (o.hand === "fingers" && o.thumb) {
      const thumbStep = (p: V3): V3 => [p[0] + d[0] * 0.6 * b.finger * H, p[1] + d[1] * 0.6 * b.finger * H, p[2] + 0.8 * b.finger * H];
      fingerChain("thumb", fingerBones, along(hand, 0.012, 0.025), thumbStep);
    }
    // Fingers spread evenly across the palm (Z), index finger in front.
    for (let f = 0; f < fingerCount; f++) {
      const z = fingerCount === 1 ? 0 : 0.018 - (0.036 * f) / (fingerCount - 1);
      fingerChain(HAND_FINGERS[f], fingerBones, along(hand, b.hand, z), (p) => along(p, b.finger));
    }
    if (o.prop && side === "r") r.add(name("prop", side), handIdx, along(hand, b.hand * 0.6, 0.01));

    // Leg
    const thigh = r.add(name("thigh", side), pelvis, at(s * b.legX, b.hips - 0.03));
    const calf = r.add(name("calf", side), thigh, at(s * b.legX, b.knee, 0.01));
    const ankle = at(s * b.legX, b.ankle, -0.01);
    const foot = r.add(name("foot", side), calf, ankle);
    // UE5 people's toes follow MetaHuman (bigtoe_01_l ... littletoe_01_l); paws and claws use toe_01_l.
    const metaToes = o.naming === "ue5" && o.foot === "toes";
    addFoot(r, o.foot, o.toes, {
      ball: name("ball", side),
      hoof: name("hoof", side),
      toe: (k) => (metaToes ? name(TOES[k - 1], side, 1) : name("toe", side, k)),
      claw: (k) => name("claw", side, k),
    }, { index: foot, at: ankle }, box.min[1] + 0.015 * H, (o.body === "chibi" ? 0.07 : 0.08) * H, 0.04 * H, -s);
  }

  // Tail: from the pelvis backwards (-Z) and slightly down.
  const tailCount = clampInt(o.tail, 0, 16);
  let tail = pelvis;
  for (let k = 1; k <= tailCount; k++) {
    tail = r.add(name("tail", "", k), tail, at(0, b.hips - 0.02 - 0.03 * (k - 1), -0.08 - 0.08 * (k - 1)));
  }
  return r.joints;
}

// ---- quadruped ----

function quadrupedName(naming: QuadrupedNaming, part: string, side = "", n = 0): string {
  if (naming === "ue5") {
    const ue: Record<string, string> = {
      root: "root", pelvis: "pelvis", spine: `spine_${pad2(n)}`, neck: `neck_${pad2(n)}`, head: "head",
      upperarm: "upperarm", lowerarm: "lowerarm", hand: "hand", finger: "finger",
      thigh: "thigh", calf: "calf", foot: "foot", ball: "ball", tail: `tail_${pad2(n)}`,
      fingertoe: `finger_${pad2(n)}`, fingerclaw: `finger_${pad2(n)}_claw`, fronthoof: "hoof_front",
      toe: `toe_${pad2(n)}`, claw: `toe_${pad2(n)}_claw`, hoof: "hoof_back",
    };
    return side ? `${ue[part]}_${side}` : ue[part];
  }
  const simple: Record<string, string> = {
    root: "Root", pelvis: "Hips", spine: `Spine${n}`, neck: `Neck${n}`, head: "Head",
    upperarm: "FrontUpperLeg", lowerarm: "FrontLowerLeg", hand: "FrontFoot", finger: "FrontToes",
    thigh: "BackUpperLeg", calf: "BackLowerLeg", foot: "BackFoot", ball: "BackToes", tail: `Tail${n}`,
    fingertoe: `FrontToe${n}`, fingerclaw: `FrontClaw${n}`, fronthoof: "FrontHoof",
    toe: `BackToe${n}`, claw: `BackClaw${n}`, hoof: "BackHoof",
  };
  return `${side ? (side === "l" ? "Left" : "Right") : ""}${simple[part]}`;
}

function quadruped(o: QuadrupedOptions, box: Box, size: V3): RigJoint[] {
  const [W, H, L] = [size[0] / 2, size[1], size[2]];
  const cx = (box.min[0] + box.max[0]) / 2;
  const cz = (box.min[2] + box.max[2]) / 2;
  // x: fraction of half-width, y: of height, z: of length (front = +Z)
  const at = (x: number, y: number, z: number): V3 => [cx + x * W, box.min[1] + y * H, cz + z * L];
  const name = (part: string, side = "", n = 0) => quadrupedName(o.naming, part, side, n);
  const spineCount = clampInt(o.spine, 2, 5);
  const neckCount = clampInt(o.neck, 1, 3);
  const r = new Builder();

  const root = o.naming === "ue5" ? r.add(name("root"), -1, at(0, 0, 0)) : -1;
  const hipsAt = at(0, 0.62, -0.3);
  const chestAt = at(0, 0.65, 0.25);
  const headAt = at(0, 0.82, 0.4);
  const pelvis = r.add(name("pelvis"), root, hipsAt);
  let chest = pelvis;
  for (let k = 1; k <= spineCount; k++) chest = r.add(name("spine", "", k), chest, lerp(hipsAt, chestAt, k / spineCount));
  let neck = chest;
  for (let k = 1; k <= neckCount; k++) neck = r.add(name("neck", "", k), neck, lerp(chestAt, headAt, k / (neckCount + 1)));
  r.add(name("head"), neck, headAt);

  for (const side of ["l", "r"] as const) {
    const s = side === "l" ? 0.6 : -0.6;
    const front = r.add(name("upperarm", side), chest, at(s, 0.58, 0.25));
    const elbow = r.add(name("lowerarm", side), front, at(s, 0.32, 0.27));
    const frontAt = at(s, 0.08, 0.25);
    const frontFoot = r.add(name("hand", side), elbow, frontAt);
    const hind = r.add(name("thigh", side), pelvis, at(s, 0.55, -0.3));
    const knee = r.add(name("calf", side), hind, at(s, 0.33, -0.27));
    const hindAt = at(s, 0.12, -0.34);
    const foot = r.add(name("foot", side), knee, hindAt);
    const ground = box.min[1] + 0.02 * H;
    const length = 0.05 * L;
    const width = 0.2 * W;
    const inward = side === "l" ? -1 : 1;
    addFoot(r, o.foot, o.toes, {
      ball: name("finger", side), hoof: name("fronthoof", side),
      toe: (k) => name("fingertoe", side, k), claw: (k) => name("fingerclaw", side, k),
    }, { index: frontFoot, at: frontAt }, ground, length, width, inward);
    addFoot(r, o.foot, o.toes, {
      ball: name("ball", side), hoof: name("hoof", side),
      toe: (k) => name("toe", side, k), claw: (k) => name("claw", side, k),
    }, { index: foot, at: hindAt }, ground, length, width, inward);
  }

  const tailCount = clampInt(o.tail, 0, 16);
  let tail = pelvis;
  const tailEnd = at(0, 0.55, -0.5);
  for (let k = 1; k <= tailCount; k++) tail = r.add(name("tail", "", k), tail, lerp(hipsAt, tailEnd, k / tailCount));
  return r.joints;
}

// ---- chain and single bone ----

const DIRECTIONS: Record<ChainDirection, { axis: 0 | 1 | 2; sign: 1 | -1 }> = {
  up: { axis: 1, sign: 1 },
  down: { axis: 1, sign: -1 },
  forward: { axis: 2, sign: 1 },
  back: { axis: 2, sign: -1 },
  left: { axis: 0, sign: 1 },
  right: { axis: 0, sign: -1 },
};

function chain(o: ChainOptions, box: Box, size: V3): RigJoint[] {
  const { axis, sign } = DIRECTIONS[o.direction];
  const count = clampInt(o.bones, 1, 32);
  const prefix = o.prefix.trim() || "bone";
  const center: V3 = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2) as V3;
  // Starts at the face of the box opposite the direction, and runs across it.
  const start: V3 = [...center];
  start[axis] = sign > 0 ? box.min[axis] : box.max[axis];
  const r = new Builder();
  let parent = -1;
  for (let k = 0; k < count; k++) {
    const p: V3 = [...start];
    p[axis] += (sign * size[axis] * k) / count;
    parent = r.add(`${prefix}_${pad2(k + 1)}`, parent, p);
  }
  return r.joints;
}

function single(o: SingleOptions, box: Box): RigJoint[] {
  const name = o.name.trim() || "root";
  return [{ name, parent: -1, position: [(box.min[0] + box.max[0]) / 2, box.min[1], (box.min[2] + box.max[2]) / 2] }];
}
