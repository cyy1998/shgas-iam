#!/usr/bin/env node
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDir, "../../../..");
const e2eWorkspaceRoot = join(repositoryRoot, "e2e/system");
const requireFromE2e = createRequire(join(e2eWorkspaceRoot, "package.json"));
const { chromium } = requireFromE2e("@playwright/test");

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function interpolate(value, vars) {
  if (typeof value === "string") {
    return value.replace(/\$\{([a-zA-Z0-9_]+)\}/gu, (match, key) =>
      key in vars && vars[key] !== undefined ? String(vars[key]) : match,
    );
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars)]));
  }
  return value;
}

function readByPath(obj, pathStr) {
  return pathStr.split(".").reduce((acc, part) => (acc != null ? acc[part] : undefined), obj);
}

function resolveLocator(page, step) {
  const exact = step.exact ?? false;
  let root = page;
  if (step.withinSelector) {
    root = page.locator(step.withinSelector);
  }
  if (step.role) {
    const opts = {};
    if (step.name !== undefined) opts.name = step.nameRegex ? new RegExp(step.name, "u") : step.name;
    if (exact) opts.exact = true;
    return root.getByRole(step.role, opts);
  }
  if (step.label !== undefined) {
    return root.getByLabel(step.label, { exact });
  }
  if (step.placeholder !== undefined) {
    return root.getByPlaceholder(step.placeholder, { exact });
  }
  if (step.title !== undefined) {
    return root.getByTitle(step.title, { exact });
  }
  if (step.text !== undefined) {
    return root.getByText(step.textRegex ? new RegExp(step.text, "u") : step.text, { exact });
  }
  if (step.selector !== undefined) {
    return root.locator(step.selector);
  }
  throw new Error(`Step "${step.action}" requires one of: role, label, placeholder, title, text, selector`);
}

async function requestViaLoopbackWithCookies(
  browserContext,
  { method, url, headers = {}, data, form, isolated = false },
) {
  const parsedUrl = new URL(url);
  const reqHeaders = { Host: parsedUrl.host, ...headers };
  if (!isolated) {
    const cookies = await browserContext.cookies(parsedUrl.href);
    if (cookies.length > 0 && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "cookie")) {
      reqHeaders.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
  }
  let body;
  if (data !== undefined) {
    body = typeof data === "string" ? data : JSON.stringify(data);
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
      reqHeaders["Content-Type"] = "application/json";
    }
  } else if (form !== undefined) {
    body = new URLSearchParams(form).toString();
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
      reqHeaders["Content-Type"] = "application/x-www-form-urlencoded";
    }
  }
  if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
    reqHeaders["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
  }
  const clientRequest = parsedUrl.protocol === "https:" ? requestHttps : requestHttp;
  const connectHost = parsedUrl.hostname.endsWith(".iam.localhost") ? "127.0.0.1" : parsedUrl.hostname;
  return await new Promise((resolvePromise, rejectPromise) => {
    const req = clientRequest(
      {
        hostname: connectHost,
        servername: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: reqHeaders,
        signal: AbortSignal.timeout(15_000),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // keep text
          }
          resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text, body: parsed });
        });
      },
    );
    req.once("error", rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function readSmsFromStubs(context, phoneNumber, purpose, timeoutMs = 10_000) {
  const url = new URL("/_stubs/sms", context.stubsOrigin);
  url.search = new URLSearchParams({ phoneNumber, purpose }).toString();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${context.stubsToken}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      throw new Error(`SMS stub readback failed with HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (payload && typeof payload.code === "string" && /^[0-9]{6}$/u.test(payload.code)) {
      return payload.code;
    }
    await delay(150);
  }
  throw new Error(`No 6-digit SMS code delivered for ${phoneNumber} (${purpose}) within ${timeoutMs}ms`);
}

async function main() {
  const args = process.argv.slice(2);
  const contextPath = getFlag(args, "--context") ?? process.env.IAM_E2E_CONTEXT_PATH;
  const evidenceDir = getFlag(args, "--evidence-dir");
  const stepsPath = getFlag(args, "--steps");
  const entry = getFlag(args, "--entry") ?? "external";
  if (!contextPath || !evidenceDir || !stepsPath) {
    throw new Error("browser-driver.mjs requires --context, --evidence-dir, and --steps");
  }

  const runtimeContext = JSON.parse(await readFile(contextPath, "utf8"));
  const stepsInput = JSON.parse(await readFile(stepsPath, "utf8"));
  const steps = Array.isArray(stepsInput) ? stepsInput : stepsInput.steps;
  if (!Array.isArray(steps)) {
    throw new Error("Steps file must be a JSON array or { steps: [...] }");
  }

  const baseOrigin = entry === "internal" ? runtimeContext.internalOrigin : runtimeContext.origin;
  const vars = {
    origin: runtimeContext.origin,
    internalOrigin: runtimeContext.internalOrigin,
    wecomMobileOrigin: runtimeContext.wecomMobileOrigin,
    baseOrigin,
    adminUsername: runtimeContext.references.adminUsername,
    adminPassword: runtimeContext.adminPassword,
    delegateeUsername: runtimeContext.references.delegateeUsername,
    unboundUsername: runtimeContext.references.unboundUsername,
    smsBindingUsername: "e2e-wecom-sms",
    smsBindingMobile: "13800005558",
    accountBindingMobile: "13800005559",
    organizationCode: runtimeContext.references.organizationCode,
    positionCode: runtimeContext.references.positionCode,
    adminClientCode: runtimeContext.references.adminClientCode,
    customSsoClientCode: runtimeContext.references.customSsoClientCode,
    customSsoRedirectUri: runtimeContext.references.customSsoRedirectUri,
    internalClientCode: runtimeContext.references.internalClientCode,
    internalApiKey: runtimeContext.internalApiKey,
    oidcClientCode: runtimeContext.references.oidcClientCode,
    oidcRedirectUri: runtimeContext.references.oidcRedirectUri,
    oidcPostLogoutRedirectUri: runtimeContext.references.oidcPostLogoutRedirectUri,
    runId: runtimeContext.runId,
  };

  const mobileCert = new X509Certificate(await readFile(join(e2eWorkspaceRoot, "test-assets/wecom-mobile-cert.pem")));
  const mobilePin = createHash("sha256")
    .update(mobileCert.publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");

  await mkdir(evidenceDir, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--host-resolver-rules=MAP internal.iam.localhost 127.0.0.1, MAP external.iam.localhost 127.0.0.1",
      `--ignore-certificate-errors-spki-list=${mobilePin}`,
    ],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const transcript = [];
  const artifacts = [];

  try {
    const browserContext = await browser.newContext({
      baseURL: baseOrigin,
      viewport: { width: 1280, height: 800 },
    });
    const page = await browserContext.newPage();
    page.setDefaultTimeout(30_000);
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err));
    });

    for (let i = 0; i < steps.length; i += 1) {
      const step = interpolate(steps[i], vars);
      const startedAt = new Date().toISOString();
      const record = { index: i, action: step.action, label: step.note ?? undefined, startedAt };

      switch (step.action) {
        case "goto": {
          const targetUrl = step.url.startsWith("http") ? step.url : new URL(step.url, baseOrigin).href;
          await page.goto(targetUrl, { waitUntil: step.waitUntil ?? "load" });
          record.url = page.url();
          break;
        }
        case "click": {
          const locator = resolveLocator(page, step);
          if (step.waitForResponse) {
            const wr = step.waitForResponse;
            const [res] = await Promise.all([
              page.waitForResponse((candidate) => {
                if (wr.urlIncludes && !candidate.url().includes(wr.urlIncludes)) return false;
                if (wr.method && candidate.request().method().toUpperCase() !== wr.method.toUpperCase()) return false;
                return true;
              }),
              locator.click(),
            ]);
            const status = res.status();
            record.response = { url: res.url(), status };
            if (wr.status !== undefined && status !== wr.status) {
              throw new Error(`Expected response status ${wr.status} for ${res.url()}, got ${status}`);
            }
            let body;
            try {
              const text = await res.text();
              try {
                body = JSON.parse(text);
              } catch {
                body = text;
              }
            } catch {
              body = { unavailableAfterNavigation: true };
            }
            if (wr.saveFile) {
              const out = join(evidenceDir, wr.saveFile);
              await mkdir(dirname(out), { recursive: true });
              await writeFile(out, `${JSON.stringify({ url: res.url(), status, body }, null, 2)}\n`, "utf8");
              artifacts.push(out);
            }
            if (wr.saveBodyAs) vars[wr.saveBodyAs] = body;
          } else {
            await locator.click();
          }
          record.url = page.url();
          break;
        }
        case "fill": {
          const locator = resolveLocator(page, step);
          await locator.fill(String(step.value));
          break;
        }
        case "press": {
          const locator = resolveLocator(page, step);
          await locator.press(step.key);
          break;
        }
        case "wait-url": {
          const timeout = step.timeoutMs ?? 30_000;
          await page.waitForURL(
            (url) => {
              if (step.urlEquals && url.href !== step.urlEquals) return false;
              if (step.pathname && url.pathname !== step.pathname) return false;
              if (step.urlIncludes && !url.href.includes(step.urlIncludes)) return false;
              return true;
            },
            { timeout },
          );
          record.url = page.url();
          break;
        }
        case "expect-visible": {
          const locator = resolveLocator(page, step);
          await locator.waitFor({ state: "visible", timeout: step.timeoutMs ?? 15_000 });
          break;
        }
        case "sms-code": {
          const code = await readSmsFromStubs(runtimeContext, step.phone, step.purpose, step.timeoutMs ?? 10_000);
          vars[step.saveAs ?? "smsCode"] = code;
          record.phone = step.phone;
          record.purpose = step.purpose;
          record.codeReceived = true;
          break;
        }
        case "cookies": {
          const cookies = await browserContext.cookies(step.url ?? baseOrigin);
          if (step.expectCookie) {
            const match = cookies.find((c) => c.name === step.expectCookie.name);
            if (!match) throw new Error(`Expected cookie "${step.expectCookie.name}" not found`);
            if (step.expectCookie.httpOnly !== undefined && match.httpOnly !== step.expectCookie.httpOnly) {
              throw new Error(
                `Cookie "${match.name}" httpOnly=${match.httpOnly}, expected ${step.expectCookie.httpOnly}`,
              );
            }
          }
          const sanitized = cookies.map((c) => ({
            name: c.name,
            domain: c.domain,
            path: c.path,
            httpOnly: c.httpOnly,
            secure: c.secure,
            sameSite: c.sameSite,
            hasValue: c.value.length > 0,
          }));
          if (step.saveFile) {
            const out = join(evidenceDir, step.saveFile);
            await mkdir(dirname(out), { recursive: true });
            await writeFile(out, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
            artifacts.push(out);
          }
          record.cookieNames = sanitized.map((c) => c.name);
          break;
        }
        case "request": {
          const method = (step.method ?? "GET").toUpperCase();
          const targetUrl = step.url.startsWith("http") ? step.url : new URL(step.url, baseOrigin).href;
          const { status, text, body } = await requestViaLoopbackWithCookies(browserContext, {
            method,
            url: targetUrl,
            headers: step.headers ?? {},
            data: step.data,
            form: step.form,
            isolated: Boolean(step.isolated),
          });
          if (step.expectStatus !== undefined && status !== step.expectStatus) {
            throw new Error(
              `Request ${method} ${targetUrl} expected HTTP ${step.expectStatus}, got ${status}: ${text}`,
            );
          }
          if (step.expectPath !== undefined) {
            const actual = readByPath(body, step.expectPath);
            if (actual !== step.expectEquals) {
              throw new Error(
                `Request ${method} ${targetUrl} expected ${step.expectPath}=${JSON.stringify(step.expectEquals)}, got ${JSON.stringify(actual)}`,
              );
            }
          }
          if (step.saveFile) {
            const out = join(evidenceDir, step.saveFile);
            await mkdir(dirname(out), { recursive: true });
            await writeFile(out, `${JSON.stringify({ method, url: targetUrl, status, body }, null, 2)}\n`, "utf8");
            artifacts.push(out);
          }
          if (step.saveAs) vars[step.saveAs] = body;
          record.status = status;
          record.url = targetUrl;
          break;
        }
        case "poll-request": {
          const method = (step.method ?? "GET").toUpperCase();
          const targetUrl = step.url.startsWith("http") ? step.url : new URL(step.url, baseOrigin).href;
          const timeoutMs = step.timeoutMs ?? 30_000;
          const intervalMs = step.intervalMs ?? 500;
          const deadline = Date.now() + timeoutMs;
          let lastStatus = 0;
          let lastBody = null;
          let matched = false;
          while (Date.now() <= deadline) {
            const res = await requestViaLoopbackWithCookies(browserContext, {
              method,
              url: targetUrl,
              headers: step.headers ?? {},
              data: step.data,
              isolated: Boolean(step.isolated),
            });
            lastStatus = res.status;
            lastBody = res.body;
            const statusOk = step.expectStatus === undefined || lastStatus === step.expectStatus;
            const pathOk = step.expectPath === undefined || readByPath(lastBody, step.expectPath) === step.expectEquals;
            if (statusOk && pathOk) {
              matched = true;
              break;
            }
            await delay(intervalMs);
          }
          if (!matched) {
            throw new Error(
              `poll-request ${method} ${targetUrl} timed out after ${timeoutMs}ms (lastStatus=${lastStatus}, lastBody=${JSON.stringify(lastBody)})`,
            );
          }
          if (step.saveFile) {
            const out = join(evidenceDir, step.saveFile);
            await mkdir(dirname(out), { recursive: true });
            await writeFile(
              out,
              `${JSON.stringify({ method, url: targetUrl, status: lastStatus, body: lastBody }, null, 2)}\n`,
              "utf8",
            );
            artifacts.push(out);
          }
          record.status = lastStatus;
          record.url = targetUrl;
          break;
        }
        case "aria-snapshot": {
          const target = step.selector ? page.locator(step.selector) : page.locator("body");
          const snapshot = await target.ariaSnapshot();
          const out = join(evidenceDir, step.file);
          await mkdir(dirname(out), { recursive: true });
          await writeFile(out, `${snapshot}\n`, "utf8");
          artifacts.push(out);
          record.file = out;
          break;
        }
        case "screenshot": {
          const out = join(evidenceDir, step.file);
          await mkdir(dirname(out), { recursive: true });
          await page.screenshot({ path: out, fullPage: step.fullPage ?? true });
          artifacts.push(out);
          record.file = out;
          break;
        }
        default:
          throw new Error(`Unsupported browser action: ${step.action}`);
      }

      record.finishedAt = new Date().toISOString();
      transcript.push(record);
    }

    const summary = {
      ok: true,
      project: runtimeContext.project,
      baseOrigin,
      finalUrl: page.url(),
      stepCount: transcript.length,
      consoleErrors,
      pageErrors,
      artifacts,
      transcript,
    };
    const transcriptPath = join(evidenceDir, "transcript.json");
    await writeFile(transcriptPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ ok: true, transcriptPath, finalUrl: summary.finalUrl, artifacts }, null, 2));
    await browserContext.close();
  } catch (error) {
    const failurePath = join(evidenceDir, "transcript-failed.json");
    await writeFile(
      failurePath,
      `${JSON.stringify({ ok: false, error: String(error), consoleErrors, pageErrors, artifacts, transcript }, null, 2)}\n`,
      "utf8",
    );
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
