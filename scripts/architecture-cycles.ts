import type { IndexedFile, Report } from "./architecture-sources.ts";

type Edge = { file: string; line: number };
type Graph = Map<string, Map<string, Edge>>;
type Workspace = "frontend" | "gateway" | "backend" | "contracts";

function addEdge(graph: Graph, from: string, to: string, edge: Edge) {
  const targets = graph.get(from) ?? new Map<string, Edge>();
  if (!targets.has(to)) targets.set(to, edge);
  graph.set(from, targets);
}

// One real path per strongly connected component. Enumerating every cycle can be exponential.
function cyclePath(graph: Graph, component: ReadonlySet<string>, start: string) {
  const previous = new Map<string, string>();
  const queue = [start];
  for (const from of queue) {
    for (const [to, edge] of graph.get(from) ?? []) {
      if (to === start) {
        const path = [start, from];
        let parent = previous.get(from);
        while (parent !== undefined) {
          path.push(parent);
          parent = previous.get(parent);
        }
        return { edge, path: path.reverse() };
      }
      if (component.has(to) && !previous.has(to)) {
        previous.set(to, from);
        queue.push(to);
      }
    }
  }
}

function checkGraphCycles(graph: Graph, ruleId: string, label: string, report: Report) {
  const visited = new Set<string>();
  const stack: string[] = [];
  const active = new Map<string, number>();

  // Tarjan's low link identifies the root when no edge leads to an earlier active node.
  function visit(node: string): number {
    const index = visited.size;
    let low = index;
    visited.add(node);
    const stackIndex = stack.length;
    stack.push(node);
    active.set(node, index);
    for (const target of graph.get(node)?.keys() ?? []) {
      if (!visited.has(target)) low = Math.min(low, visit(target));
      else low = Math.min(low, active.get(target) ?? index);
    }
    if (low !== index) return low;

    const component = new Set(stack.splice(stackIndex));
    let start = node;
    for (const member of component) {
      active.delete(member);
      if (member < start) start = member;
    }
    if (component.size > 1 || graph.get(node)?.has(node)) {
      const cycle = cyclePath(graph, component, start);
      if (cycle) report(ruleId, cycle.edge.file, cycle.edge.line, `${label} cycle: ${cycle.path.join(" -> ")}.`);
    }
    return low;
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) visit(node);
  }
}

export function checkWorkspaceCycles(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: Workspace,
  moduleOf: (relativePath: string) => string | undefined,
  report: Report,
) {
  const files: Graph = new Map();
  const modules: Graph = new Map();
  for (const { file, dependencies } of sources) {
    const from = file.slice(sourceRoot.length + 1);
    const sourceModule = moduleOf(from);
    for (const { targetFile, line } of dependencies) {
      if (!targetFile) continue;
      const to = targetFile.slice(sourceRoot.length + 1);
      const edge = { file, line };
      addEdge(files, from, to, edge);
      const targetModule = moduleOf(to);
      if (sourceModule && targetModule && sourceModule !== targetModule) {
        addEdge(modules, sourceModule, targetModule, edge);
      }
    }
  }
  checkGraphCycles(files, `${workspace}-import-cycle`, "Import", report);
  checkGraphCycles(modules, `${workspace}-module-cycle`, "Module", report);
}
