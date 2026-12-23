// Every skeleton option once: the CLI flags, the MCP tool inputs and the
// validation are all built from OPTION_SPECS, so the three never disagree.
// The options themselves (and their defaults) are Studio's: app/src/rig-templates.ts.

import {
  defaultOptions,
  FOOT_TYPES,
  RIG_KINDS,
  type RigKind,
  type RigOptions,
} from "../../../app/src/rig-templates";

export const KINDS = RIG_KINDS.map((k) => k.value);

interface Base {
  /** Key in the options object (camelCase); the CLI flag is its kebab-case form. */
  key: string;
  help: string;
  /** Which rig kinds use it. */
  kinds: RigKind[];
}
export type OptionSpec = Base &
  (
    | { type: "enum"; values: string[]; perKind?: Partial<Record<RigKind, string[]>> }
    | { type: "int"; min: number; max: number; perKind?: Partial<Record<RigKind, [number, number]>> }
    | { type: "bool" }
    | { type: "string" }
  );

export const OPTION_SPECS: OptionSpec[] = [
  { key: "naming", type: "enum", values: ["ue5", "mixamo", "simple"], perKind: { quadruped: ["ue5", "simple"] }, kinds: ["humanoid", "quadruped"], help: "Bone names: ue5 (Unreal Mannequin), mixamo (humanoid only) or simple" },
  { key: "body", type: "enum", values: ["realistic", "chibi"], kinds: ["humanoid"], help: "Proportions: realistic, or chibi (big head, short legs)" },
  { key: "arms", type: "enum", values: ["a", "t"], kinds: ["humanoid"], help: "Starting arm pose: a (45° down) or t (straight out)" },
  { key: "spine", type: "int", min: 2, max: 5, kinds: ["humanoid", "quadruped"], help: "Spine bones" },
  { key: "neck", type: "int", min: 1, max: 3, perKind: { humanoid: [1, 2] }, kinds: ["humanoid", "quadruped"], help: "Neck bones (humanoid 1-2, quadruped 1-3)" },
  { key: "hand", type: "enum", values: ["simple", "fingers"], kinds: ["humanoid"], help: "simple (hand bone only) or fingers" },
  { key: "fingers", type: "int", min: 0, max: 4, kinds: ["humanoid"], help: "Fingers per hand besides the thumb (with hand=fingers)" },
  { key: "thumb", type: "bool", kinds: ["humanoid"], help: "A thumb (with hand=fingers)" },
  { key: "fingerBones", type: "int", min: 1, max: 3, kinds: ["humanoid"], help: "Bones per finger and thumb" },
  { key: "foot", type: "enum", values: FOOT_TYPES.map((f) => f.value), kinds: ["humanoid", "quadruped"], help: "Feet: none, shoe (heel-toe roll), hoof, toes, paw or claw" },
  { key: "toes", type: "int", min: 1, max: 5, kinds: ["humanoid", "quadruped"], help: "Toes per foot (with foot=toes, paw or claw)" },
  { key: "tail", type: "int", min: 0, max: 16, kinds: ["humanoid", "quadruped"], help: "Tail bones (0 = none)" },
  { key: "prop", type: "bool", kinds: ["humanoid"], help: "A prop bone in the right hand (staff, weapon)" },
  { key: "prefix", type: "string", kinds: ["chain"], help: "Bone names are <prefix>_01, <prefix>_02, ..." },
  { key: "bones", type: "int", min: 1, max: 32, kinds: ["chain"], help: "Bones in the chain" },
  { key: "direction", type: "enum", values: ["up", "down", "forward", "back", "left", "right"], kinds: ["chain"], help: "Which way the chain runs through the model" },
  { key: "name", type: "string", kinds: ["single"], help: "Name of the bone" },
];

export const flagOf = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Turn loose values (CLI strings, or MCP JSON) into checked options for one kind.
 * Missing values take Studio's defaults; unknown or out-of-range ones throw with a readable message.
 */
export function parseRigOptions(kind: string, values: Record<string, unknown>): RigOptions {
  if (!KINDS.includes(kind as RigKind)) throw new Error(`kind must be one of: ${KINDS.join(", ")}`);
  const k = kind as RigKind;
  const out = defaultOptions(k) as unknown as Record<string, unknown>;
  for (const [key, raw] of Object.entries(values)) {
    if (raw === undefined || raw === null) continue;
    const spec = OPTION_SPECS.find((s) => s.key === key);
    if (!spec) throw new Error(`unknown option "${key}"`);
    if (!spec.kinds.includes(k)) throw new Error(`"${flagOf(key)}" doesn't apply to a ${k} rig (it's for ${spec.kinds.join(", ")})`);
    switch (spec.type) {
      case "enum": {
        const allowed = spec.perKind?.[k] ?? spec.values;
        const v = String(raw).toLowerCase();
        if (!allowed.includes(v)) throw new Error(`"${flagOf(key)}" must be one of: ${allowed.join(", ")}`);
        out[key] = v;
        break;
      }
      case "int": {
        const [min, max] = spec.perKind?.[k] ?? [spec.min, spec.max];
        const v = typeof raw === "number" ? raw : Number(String(raw).trim());
        if (!Number.isInteger(v) || v < min || v > max) throw new Error(`"${flagOf(key)}" must be a whole number from ${min} to ${max}`);
        out[key] = v;
        break;
      }
      case "bool": {
        if (typeof raw === "boolean") out[key] = raw;
        else {
          const v = String(raw).toLowerCase();
          if (["on", "true", "yes", "1"].includes(v)) out[key] = true;
          else if (["off", "false", "no", "0"].includes(v)) out[key] = false;
          else throw new Error(`"${flagOf(key)}" must be on or off`);
        }
        break;
      }
      case "string": {
        const v = String(raw).trim();
        if (!v) throw new Error(`"${flagOf(key)}" can't be empty`);
        out[key] = v;
        break;
      }
    }
  }
  return out as unknown as RigOptions;
}
