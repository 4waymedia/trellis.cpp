# trellis-rig

Add, inspect and fit skeletons in GLB files, from the command line or as an
MCP server, so an AI agent can rig a model the way Trellis Studio's Rig view does.

It runs the same code as Studio (`app/src/rig-templates.ts`, `app/src/rig-glb.ts`):
the same default skeletons and options, and the same rule for every edit: **the
mesh never moves**. Everything stays on this machine; tools read and write GLB
files by path.

## Build

Node 20 or newer.

```powershell
cd tools\trellis-rig
npm ci
npm run build       # dist\trellis-rig.mjs (CLI) and dist\trellis-rig-mcp.mjs (MCP server)
npm test            # smoke test: builds a box GLB, runs add / info / move, checks the mesh never moves
npm run typecheck
```

## CLI

```text
trellis-rig templates [--json]
trellis-rig info <model.glb> [--json]
trellis-rig add  <model.glb> --kind humanoid|quadruped|chain|single [options] [-o out.glb] [--overwrite] [--json]
trellis-rig move <model.glb> --joint <name> (--by x,y,z | --to x,y,z) [--alone] (-o out.glb | --in-place) [--overwrite] [--json]
trellis-rig weights <model.glb> [--method geodesic|distance] (-o out.glb | --in-place) [--overwrite] [--json]
trellis-rig assign  <model.glb> --joint <name> --box x0,y0,z0,x1,y1,z1 [--smooth 0.03] (-o out.glb | --in-place) [--overwrite] [--json]
```

```powershell
# A three-fingered chibi reaper with simple feet
node dist\trellis-rig.mjs add reaper.glb --kind humanoid --body chibi --hand fingers --fingers 3 --foot shoe
node dist\trellis-rig.mjs info reaper_rig.glb
node dist\trellis-rig.mjs move reaper_rig.glb --joint hand_l --by 0,-0.04,0 --in-place
node dist\trellis-rig.mjs weights reaper_rig.glb --in-place
```

- `add` writes `<model>_rig.glb` by default and refuses a model that already has a skeleton.
- `move` needs `-o` or `--in-place`, so the input is never changed by accident. Its
  children move along unless `--alone`.
- No file is replaced without `--overwrite`.
- `--help` lists every option for `add`, with its range. Options left out take Studio's defaults.
- Exit codes: 0 done, 1 the command failed (message on stderr), 2 bad usage.

Axes are glTF's: +Y up, the model faces +Z, its left side is +X. Positions are in
scene units, as `info` prints them.

## MCP server

`dist/trellis-rig-mcp.mjs` speaks MCP over stdio. Tools:

| Tool | Does |
|---|---|
| `rig_templates` | Rig kinds, every option with its range and default |
| `rig_info` | Joints: name, parent, position, vertices each one moves; the model's bounding box |
| `rig_add` | Add a default skeleton (options as fields), write `<input>_rig.glb` or `output` |
| `rig_move` | Move a joint by `by` or `to`; children along unless `children: false`; `output` or `in_place` |
| `rig_assign` | Everything inside a box (scene coordinates) follows one joint 100%: a staff with its hand |
| `rig_weights` | Weight every vertex from the skeleton as it stands (nearest bones share it); `output` or `in_place` |

Claude Code:

```powershell
claude mcp add trellis-rig -- node F:\Trellis\trellis.cpp\tools\trellis-rig\dist\trellis-rig-mcp.mjs
```

Claude Desktop (`claude_desktop_config.json`) or any MCP client:

```json
{
  "mcpServers": {
    "trellis-rig": {
      "command": "node",
      "args": ["F:\\Trellis\\trellis.cpp\\tools\\trellis-rig\\dist\\trellis-rig-mcp.mjs"]
    }
  }
}
```

## What a new skeleton is

`add` binds every vertex to the root joint (glTF allows a skin only on meshes
that carry weights), so the model looks and exports as before but nothing bends yet.
The order is: `add` → fit the joints with `move` (or Studio's handles) → `weights`.

`weights` shares each vertex among its 4 nearest bones (bone = joint to child
joints), closer bones counting far more. By default distance is **geodesic**: measured
through the model's voxels, never across empty space, so an arm held in front of the
chest doesn't drive the chest (the way round goes through the shoulder). `--method
distance` uses straight-line distance instead. The floor root and prop bones are left
out. It's a good first pass; cloth between the legs (robes) may stretch on wide
strides. **Fit the joints first**: a joint in the wrong place (e.g. the shoulder joint
at the fist) gives wrong weights whatever the method.

`assign` then fixes parts that must move rigidly with one bone: everything inside a
box gets 100% on that joint (a staff with the hand that holds it, a helmet with the
head). `--smooth` blends the vertices just outside the box towards the joint, by distance
along the surface (a fraction of the model's size: 0.03 soft, 0.06 softer), so the seam
bends softly instead of creasing. Run it after `weights`, which would replace it. In Studio the same tool is
**Assign area**: drag a box on the model; "Visible only" skips what's hidden behind, and
Edge (Hard / Soft / Softer) is the same smoothing.

## Limits

- `add`: models whose meshes share one transform (every Trellis output does).
- `move`: GLBs whose inverse bind matrices are float `MAT4` in the binary chunk (the usual case).
- `info` and `move` report and edit the first skin when a file has several.
