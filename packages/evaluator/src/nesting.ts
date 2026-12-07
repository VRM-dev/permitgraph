/**
 * How deep group nesting goes in a snapshot, measured in linear time so it
 * can run on every import before any per-principal traversal.
 *
 * Groups that reach each other (a membership cycle) are collapsed into one
 * component. `depth` is the largest number of groups on any membership
 * chain, counting every group of a cycle the chain passes through. That is
 * an upper bound on how many groups a breadth-first walk from one principal
 * can visit along a single chain, so a limit on it bounds the length of
 * every chain the evaluator builds as evidence.
 */
export interface NestingReport {
  /** Groups on the deepest chain: 0 without groups, 1 when no group belongs to another group. */
  depth: number;
  /** A group where a chain of `depth` groups starts (smallest id among the candidates), or null. */
  deepestStart: string | null;
  /** Each membership cycle as its sorted group ids (self-membership included), sorted by first id. */
  cycles: string[][];
}

/**
 * `groupsOf` maps a group to the groups it is a direct member of. Edges to
 * ids outside `groups` are ignored, so callers can pass partially valid data.
 */
export function measureNesting(
  groups: Iterable<string>,
  groupsOf: { get(id: string): readonly string[] | undefined },
): NestingReport {
  const ids = [...new Set(groups)].sort(compare);
  const known = new Set(ids);
  const parents = (id: string): string[] => (groupsOf.get(id) ?? []).filter((g) => known.has(g));

  // Tarjan's strongly connected components, iterative so deep chains cannot
  // overflow the call stack. Components come out in reverse topological
  // order: every component a group belongs to is finished before it.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const componentOf = new Map<string, number>();
  const components: string[][] = [];
  let counter = 0;

  for (const root of ids) {
    if (index.has(root)) continue;
    const work: Array<{ id: string; next: string[]; at: number }> = [];
    const open = (id: string) => {
      index.set(id, counter);
      low.set(id, counter);
      counter++;
      stack.push(id);
      onStack.add(id);
      work.push({ id, next: parents(id), at: 0 });
    };
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      if (frame.at < frame.next.length) {
        const parent = frame.next[frame.at++]!;
        if (!index.has(parent)) open(parent);
        else if (onStack.has(parent)) low.set(frame.id, Math.min(low.get(frame.id)!, index.get(parent)!));
        continue;
      }
      work.pop();
      const caller = work[work.length - 1];
      if (caller) low.set(caller.id, Math.min(low.get(caller.id)!, low.get(frame.id)!));
      if (low.get(frame.id) === index.get(frame.id)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          componentOf.set(member, components.length);
          component.push(member);
        } while (member !== frame.id);
        components.push(component.sort(compare));
      }
    }
  }

  // Heaviest chain starting in each component, parents first.
  const weight: number[] = [];
  const cycles: string[][] = [];
  components.forEach((component, c) => {
    let above = 0;
    let selfLoop = false;
    for (const id of component) {
      for (const parent of parents(id)) {
        const pc = componentOf.get(parent)!;
        if (pc === c) {
          selfLoop = true;
          continue;
        }
        above = Math.max(above, weight[pc]!);
      }
    }
    weight[c] = component.length + above;
    if (component.length > 1 || selfLoop) cycles.push(component);
  });

  let depth = 0;
  let deepestStart: string | null = null;
  for (const id of ids) {
    const w = weight[componentOf.get(id)!]!;
    if (w > depth) {
      depth = w;
      deepestStart = id;
    }
  }
  cycles.sort((a, b) => compare(a[0]!, b[0]!));
  return { depth, deepestStart, cycles };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
