import { existsSync, globSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import GithubSlugger from "github-slugger";
import MarkdownIt from "markdown-it";
import {
  collectManagedWorkspaceReadmes,
  FORBIDDEN_SUB_ROUTERS,
  PROMPT_LINK_CHECK_DIR,
  ROOT_DOCUMENTATION_FILES,
} from "./docs-scope.ts";

type Finding = {
  file: string;
  message: string;
};

type MarkdownDocument = {
  links: Set<string>;
  anchors: Set<string>;
};

const repoRoot = join(import.meta.dirname, "..");
const docsRoot = join(repoRoot, "docs");
const indexPath = join(docsRoot, "index.md");
const findings: Finding[] = [];
const markdown = new MarkdownIt({ html: true });
const markdownCache = new Map<string, MarkdownDocument>();

const indexedDocs = parseIndex();
const allDocsFiles = listMarkdownFiles(docsRoot).map((file) => toRepoPath(file));
const workspaceReadmes = collectManagedWorkspaceReadmes(repoRoot);
const docs = [...allDocsFiles.filter((file) => file !== "docs/index.md"), ...workspaceReadmes].sort();
const promptFiles = new Set(listPromptFiles());
const linkCheckFiles = [...allDocsFiles, ...workspaceReadmes, ...ROOT_DOCUMENTATION_FILES, ...promptFiles].sort();

for (const dir of [".claude/skills", ".kiro/skills"]) {
  for (const file of globSync(`${dir}/**/SKILL.md`, { cwd: repoRoot })) {
    fail(file, "Use .agents/skills for project skills.");
  }
}
for (const file of FORBIDDEN_SUB_ROUTERS) {
  if (lstatSync(join(repoRoot, file), { throwIfNoEntry: false })) {
    fail(file, "move navigation entries to docs/index.md and remove this sub-router");
  }
}
checkIndexCoverage(indexedDocs, docs);
checkPromptInputs();
const checkedFileCount = checkMarkdownLinks(linkCheckFiles);

if (findings.length > 0) {
  console.error("Docs index guard failed:");
  for (const finding of findings) {
    console.error(`- ${finding.file}: ${finding.message}`);
  }
  process.exit(1);
}

console.log(`Docs index guard passed: ${docs.length} docs indexed, ${checkedFileCount} markdown files link-checked.`);

function parseIndex(): Set<string> {
  if (!existsSync(indexPath)) {
    fail("docs/index.md", "missing docs index");
    return new Set();
  }

  const indexed = new Set<string>();
  const text = read("docs/index.md");
  let inCatalog = false;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "## 文档清单") {
      inCatalog = true;
      continue;
    }
    if (inCatalog && trimmed.startsWith("## ")) {
      inCatalog = false;
      continue;
    }
    if (!inCatalog) continue;

    let entryCell: string | null = null;
    if (trimmed.startsWith("- [")) {
      entryCell = trimmed.slice(2).trim();
    } else if (trimmed.startsWith("| [")) {
      const cells = trimmed
        .slice(1, trimmed.endsWith("|") ? -1 : undefined)
        .split("|")
        .map((cell) => cell.trim());
      entryCell = cells[0] ?? "";
    }
    if (entryCell === null) continue;

    const linkTarget = markdown
      .parseInline(entryCell, {})[0]
      ?.children?.find((token) => token.type === "link_open")
      ?.attrGet("href");

    if (typeof linkTarget !== "string" || !linkTarget) {
      fail("docs/index.md", `index entry must start with a markdown link: ${trimmed}`);
      continue;
    }
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(linkTarget)) continue;

    const path = toRepoPath(resolveLinkPath("docs/index.md", linkTarget));
    if (indexed.has(path)) {
      fail("docs/index.md", `${path} is indexed more than once`);
      continue;
    }

    indexed.add(path);
  }

  if (indexed.size === 0) {
    fail("docs/index.md", "no document entries found under ## 文档清单");
  }

  return indexed;
}

function checkIndexCoverage(indexed: Set<string>, docs: string[]): void {
  const docsSet = new Set(docs);

  for (const doc of docs) {
    if (!indexed.has(doc)) {
      fail("docs/index.md", `${doc} is missing from the docs index`);
    }
  }

  for (const doc of indexed) {
    if (!docsSet.has(doc)) {
      fail("docs/index.md", `${doc} is indexed but is not a managed document`);
    }
  }
}

function checkPromptInputs() {
  const review = ["BASE_SHA", "CANDIDATE_SHA", "SPEC", "TICKETS"];
  const inputs = {
    "implement.md": ["BASE_SHA", "SPEC", "TICKET"],
    "implement-issue.md": ["BASE_SHA", "ISSUE"],
    "review-spec.md": review,
    "review-standards.md": review,
    "repair-and-verify.md": [...review, "REVIEW_REPORT"],
  };
  for (const [name, keys] of Object.entries(inputs)) {
    const file = `${PROMPT_LINK_CHECK_DIR}/${name}`;
    if (!promptFiles.has(file)) {
      fail(file, "missing AFK prompt");
      continue;
    }
    const required = new Set(["PHASE_BOUNDARIES", ...keys]);
    const template = read(file);
    if (name === "repair-and-verify.md" && !/<pr-body>[\s\S]+?<\/pr-body>/u.test(template)) {
      fail(file, "missing AFK output <pr-body>...</pr-body>");
    }
    const found = new Set([...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)].map((match) => match[1]));
    for (const key of required) if (!found.has(key)) fail(file, `missing AFK input ${key}`);
    for (const key of found) if (!key || !required.has(key)) fail(file, `unknown AFK input ${key}`);
  }
}

function listPromptFiles(): string[] {
  const directory = join(repoRoot, PROMPT_LINK_CHECK_DIR);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `${PROMPT_LINK_CHECK_DIR}/${entry.name}`);
}

function checkMarkdownLinks(initialFiles: string[]): number {
  const visited = new Set<string>(initialFiles);

  for (const file of visited) {
    if (!statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile()) {
      fail(file, "managed markdown file is missing");
      continue;
    }
    for (const target of getMarkdownDocument(file).links) {
      if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;

      const hashIndex = target.indexOf("#");
      const anchor = hashIndex === -1 ? "" : decodeLinkPart(target.slice(hashIndex + 1));
      const targetPath = resolveLinkPath(file, target);
      const targetFile = toRepoPath(targetPath);

      if (targetFile === ".." || targetFile.startsWith("../") || isAbsolute(targetFile)) {
        fail(file, `markdown link leaves the repository: ${target}`);
        continue;
      }

      if (!existsSync(targetPath)) {
        fail(file, `broken markdown link target: ${target}`);
        continue;
      }

      if (!/\.md$/i.test(targetFile) || !statSync(targetPath).isFile()) continue;

      visited.add(targetFile);
      if (anchor && !getMarkdownDocument(targetFile).anchors.has(anchor)) {
        fail(file, `broken markdown anchor "#${anchor}" in link target: ${target}`);
      }
    }
  }

  return visited.size;
}

function getMarkdownDocument(file: string): MarkdownDocument {
  const cached = markdownCache.get(file);
  if (cached) return cached;

  const env = {};
  const isPrompt = promptFiles.has(file);
  const source = read(file);
  const tokens = markdown.parse(isPrompt ? source.replace(/\{\{[^{}]*\}\}/gu, "") : source, env);
  const anchors = new Set<string>();
  const slugger = new GithubSlugger();

  for (const [index, token] of tokens.entries()) {
    if (token.type === "fence" && /^ *\t/mu.test(token.content)) {
      fail(file, `use spaces for indentation in the code block at line ${(token.map?.[0] ?? 0) + 1}`);
    }
    if (token.type !== "heading_open") continue;
    const heading = (tokens[index + 1]?.children ?? [])
      .filter((child) => child.type === "text" || child.type === "code_inline")
      .map((child) => child.content)
      .join("");
    anchors.add(slugger.slug(heading.trim()));
  }

  const links = new Set<string>();
  if (isPrompt) {
    for (const token of tokens) {
      for (const child of token.children ?? []) {
        if (child.type === "code_inline" && /^\/?(?:[^\s/?#]+\/)*[^\s/?#]+\.md(?:#[^\s]+)?$/u.test(child.content)) {
          links.add(child.content.startsWith("/") ? child.content : `/${child.content}`);
        }
      }
    }
  }
  new HTMLRewriter()
    .on("a[href], img[src]", {
      element(element) {
        const link = element.getAttribute(element.tagName === "a" ? "href" : "src");
        if (link) links.add(markdown.utils.unescapeAll(link).trim());
      },
    })
    .on("[id], a[name]", {
      element(element) {
        const id = element.getAttribute("id");
        const name = element.tagName === "a" ? element.getAttribute("name") : null;
        if (id) anchors.add(markdown.utils.unescapeAll(id));
        if (name) anchors.add(markdown.utils.unescapeAll(name));
      },
    })
    .transform(markdown.renderer.render(tokens, markdown.options, env));

  const document = { links, anchors };
  markdownCache.set(file, document);
  return document;
}

function decodeLinkPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveLinkPath(file: string, target: string): string {
  const path = decodeLinkPart(target.split(/[?#]/, 1)[0] ?? "");
  const source = join(repoRoot, file);
  if (!path) return source;
  return path.startsWith("/") ? resolve(repoRoot, `.${path}`) : resolve(dirname(source), path);
}

function listMarkdownFiles(dir: string): string[] {
  const result: string[] = [];

  for (const dirEntry of readdirSync(dir, { withFileTypes: true })) {
    const absolutePath = join(dir, dirEntry.name);

    if (dirEntry.isDirectory()) {
      result.push(...listMarkdownFiles(absolutePath));
    } else if (dirEntry.isFile() && dirEntry.name.endsWith(".md")) {
      result.push(absolutePath);
    }
  }

  return result;
}

function toRepoPath(file: string): string {
  return relative(repoRoot, file);
}

function read(file: string): string {
  return readFileSync(join(repoRoot, file), "utf8");
}

function fail(file: string, message: string): void {
  findings.push({ file, message });
}
