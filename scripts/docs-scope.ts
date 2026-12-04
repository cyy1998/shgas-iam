import { existsSync, globSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const ROOT_DOCUMENTATION_FILES = ["README.md", "AGENTS.md", "GLOSSARY.md"];
export const EXTRA_MANAGED_DOCS = ["e2e/system/test-assets/README.md"];
export const WORKSPACE_README_ROOTS = ["apps", "packages"];
export const FORBIDDEN_SUB_ROUTERS = ["docs/features/README.md", "docs/guides/README.md", "docs/releases/README.md"];
export const PROMPT_LINK_CHECK_DIR = ".sandcastle/prompts";

function isWorkspaceReadme(path: string): boolean {
  if (path.startsWith("apps/iam-backend/src/")) return path.endsWith("/README.md");
  const [root, workspace, file, ...rest] = path.split("/");
  return (
    root !== undefined &&
    WORKSPACE_README_ROOTS.includes(root) &&
    Boolean(workspace) &&
    workspace !== "node_modules" &&
    file === "README.md" &&
    rest.length === 0
  );
}

export function isDocumentationPath(path: string): boolean {
  return (
    (path.startsWith("docs/") && path.endsWith(".md")) ||
    ROOT_DOCUMENTATION_FILES.includes(path) ||
    EXTRA_MANAGED_DOCS.includes(path) ||
    isWorkspaceReadme(path)
  );
}

export function collectManagedWorkspaceReadmes(repoRoot: string): string[] {
  const files = [...EXTRA_MANAGED_DOCS, ...globSync("apps/iam-backend/src/**/README.md", { cwd: repoRoot })];

  for (const root of WORKSPACE_README_ROOTS) {
    const absoluteRoot = join(repoRoot, root);
    if (!existsSync(absoluteRoot)) continue;

    for (const entry of readdirSync(absoluteRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = `${root}/${entry.name}/README.md`;
      if (isWorkspaceReadme(file) && statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile()) {
        files.push(file);
      }
    }
  }

  return files.sort();
}
