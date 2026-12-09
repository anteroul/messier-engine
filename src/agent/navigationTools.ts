// Tools for navigation (src/engine/navigation.ts): baking a scene's navmeshes to see what agents can walk on, and
// finding paths over them, so a level can be checked for its agents without running the game.
import { NavMeshSurface } from '../engine/navigation';
import { objectRef, round } from './describe';
import { number, object, string, tuple } from './schema';
import type { AgentTool, ToolOutput } from './tools';

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });
const point = (p: ArrayLike<number>) => Array.from(p, round);

const bakeNavMesh: AgentTool = {
  name: 'bake_nav_mesh',
  description:
    "Bakes the scene's NavMesh Surfaces as the game does when it starts, and reports each: its walkable area (square meters), how many " +
    "separate areas it falls into (agents can't get from one to another), its bounds and any warnings. Nothing is saved (the game bakes " +
    'again). Use it after building or changing a level, then find_path to check that agents get where they should.',
  input: object({}),
  mutates: false,
  scoped: true,
  run(_input, ctx) {
    const surfaces = ctx.host.scene.query(NavMeshSurface);
    if (!surfaces.length) return { text: 'The scene has no (enabled) NavMesh Surface: add one with set_nav_mesh_surface.', isError: true };
    return json({
      surfaces: surfaces.map((s) => {
        const data = s.bake();
        const base = { object: objectRef(s.gameObject), agentType: s.agentType };
        if (!data) return { ...base, area: 0, note: s.include === 'children' ? 'Nothing to walk on under this object.' : 'Nothing to walk on in the scene.' };
        return {
          ...base,
          area: round(data.stats.area),
          islands: data.stats.islands,
          pieces: data.stats.pieces,
          boundsMin: point(data.boundsMin),
          boundsMax: point(data.boundsMax),
          ms: round(data.stats.ms),
          ...(data.warnings.length ? { warnings: data.warnings } : {}),
        };
      }),
    });
  },
};

const findPath: AgentTool = {
  name: 'find_path',
  description:
    "Finds the path an agent would walk between two points over the scene's navmesh (the NavMesh Surface of agentType, baked if " +
    "needed): its corners, its length, and whether it gets there (partial: walls, gaps or slopes too steep stop it, so it ends as near " +
    'as it gets). The points may be up to maxDistance from the navmesh.',
  input: object(
    {
      from: tuple(3, 'Start point (world)'),
      to: tuple(3, 'End point (world)'),
      agentType: string('The agent type (default empty)'),
      maxDistance: number('How far from the navmesh the points may be (meters, default 2)', 0, 100),
    },
    ['from', 'to'],
  ),
  mutates: false,
  scoped: true,
  run(input, ctx) {
    const nav = ctx.host.scene.navigation;
    const agentType = typeof input.agentType === 'string' ? input.agentType : '';
    const from = input.from as [number, number, number];
    const to = input.to as [number, number, number];
    const maxDistance = typeof input.maxDistance === 'number' ? input.maxDistance : 2;
    const mesh = nav.navMesh(agentType, from);
    if (!mesh) {
      const any = ctx.host.scene.query(NavMeshSurface).some((s) => s.agentType === agentType);
      return {
        text: any ? `The NavMesh Surface for agent type "${agentType}" has nothing to walk on.` : `The scene has no NavMesh Surface for agent type "${agentType}".`,
        isError: true,
      };
    }
    const path = nav.findPath(from, to, { agentType, maxDistance });
    if (!path) {
      const off = [mesh.locate(from, maxDistance) ? null : 'from', mesh.locate(to, maxDistance) ? null : 'to'].filter(Boolean);
      const nearest = (p: [number, number, number]) => {
        const l = mesh.locate(p, 50);
        return l ? point(l.point) : null;
      };
      return json({ found: false, reason: `${off.join(' and ')} not within ${maxDistance} m of the navmesh`, nearestFrom: nearest(from), nearestTo: nearest(to) });
    }
    return json({ found: true, partial: path.partial, length: round(path.length), points: path.points.map(point) });
  },
};

export const NAVIGATION_TOOLS: AgentTool[] = [bakeNavMesh, findPath];
