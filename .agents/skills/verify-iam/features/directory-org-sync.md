# Directory organization sync

Directory organization sync lets an administrator create or update an organization in `/iam-admin/organizations`, triggers asynchronous Worker publication to the Organization Document read model, and exposes the new organization through the Internal Filter DSL search endpoint (`/api/iam/internal/organizations/search-dsl`).

## Sub-features

- `org-ui-create` creates a new organization in Admin Console under the organization tree.
- `org-worker-publish` asynchronously publishes the committed organization write via Outbox and Worker into the Organization Document.
- `org-internal-search` reads the published organization back via `POST /api/iam/internal/organizations/search-dsl` using the Internal API key.
- `subject-disable-enforce` disables a user via Admin and immediately rejects that user's existing Custom SSO session with HTTP `401`.

## How to get to it (user POV)

- Sign into `/iam-admin/`, navigate to `组织管理` (`/iam-admin/organizations`), click `新建根组织` (or select an organization in the tree and click `+ 下级组织`), fill `组织编码`, `组织名称`, and `组织类型`, and submit.
- Query the published directory as a downstream service via `POST /api/iam/internal/organizations/search-dsl` with header `apikey: <internalApiKey>`.

## Driving it with verify-iam

Preconditions:

- Isolated IAM stack is running and `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` returns `"ok": true` (including `worker` running).
- Baseline state was freshly launched or restored via `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`.
- No organization exists with code `VERIFY-ORG-01`.

- **Verify baseline absence via Internal API.** Run:
  ```bash
  .agents/skills/verify-iam/scripts/verify-iam.ts http \
    --context "$CTX" \
    POST /api/iam/internal/organizations/search-dsl \
    --header "apikey: $INTERNAL_API_KEY" \
    --data '{"filter":{"field":"code","op":"eq","value":"VERIFY-ORG-01"}}' \
    --save test-results/verify-iam/proof/directory-org-sync/01-before-search.json
  ```
  Response is HTTP `200` with `data.total === 0`.
- **Create the organization in Admin UI and poll Internal search for Worker publication.** Run `.agents/skills/verify-iam/scripts/verify-iam.ts browser --context "$CTX" --evidence-dir test-results/verify-iam/proof/directory-org-sync` with steps:
  ```json
  [
    { "action": "goto", "url": "/iam-admin/" },
    { "action": "fill", "label": "工号 / 账号", "value": "${adminUsername}" },
    { "action": "fill", "placeholder": "请输入登录密码", "value": "${adminPassword}" },
    { "action": "click", "role": "button", "name": "安全登录" },
    { "action": "click", "role": "button", "name": "跳过", "exact": true },
    { "action": "wait-url", "urlIncludes": "/iam-admin/" },
    { "action": "goto", "url": "/iam-admin/organizations" },
    { "action": "click", "role": "button", "name": "新建根组织" },
    { "action": "fill", "label": "组织编码", "value": "VERIFY-ORG-01" },
    { "action": "fill", "label": "组织名称", "value": "Verify Sync Department" },
    { "action": "click", "label": "组织类型" },
    { "action": "click", "withinSelector": ".ant-select-dropdown:visible", "text": "部门", "exact": true },
    {
      "action": "click",
      "role": "button",
      "name": "确\\s*定",
      "nameRegex": true,
      "waitForResponse": { "urlIncludes": "admin.organization.create", "status": 200, "saveFile": "02-org-create-rpc.json" }
    },
    { "action": "expect-visible", "text": "Verify Sync Department" },
    { "action": "aria-snapshot", "file": "03-org-page.aria.txt" },
    { "action": "screenshot", "file": "03-org-page.png" },
    {
      "action": "poll-request",
      "method": "POST",
      "url": "/api/iam/internal/organizations/search-dsl",
      "headers": { "apikey": "${internalApiKey}" },
      "data": { "filter": { "field": "code", "op": "eq", "value": "VERIFY-ORG-01" } },
      "expectStatus": 200,
      "expectPath": "data.total",
      "expectEquals": 1,
      "timeoutMs": 30000,
      "saveFile": "04-after-internal-search.json"
    }
  ]
  ```
  `admin.organization.create` commits, the new organization appears in the Admin tree, and `poll-request` observes `data.total === 1` with `code: "VERIFY-ORG-01"` once Worker publishes the Organization Document.
- **Full automated companion spec (including subject disable -> SSO 401).** Run `.agents/skills/verify-iam/scripts/verify-iam.ts spec --context "$CTX" --spec specs/container/subject-access-and-org-sync.spec.ts --evidence-dir test-results/verify-iam/proof/org-sync-spec`. Both tests pass.

## Gotchas

- Organization publication to Internal search is asynchronous via PostgreSQL Outbox and `worker`. A single immediate `POST /api/iam/internal/organizations/search-dsl` right after UI submit can legitimately return `total: 0`; always poll (`poll-request`) up to 30s and check `verify-iam.ts logs --context "$CTX" --service worker` if publication stalls.
- Ant Design Chinese modal submit buttons insert a space between two CJK characters (`确 定`); match with `nameRegex: true` and `"确\\s*定"`.
- Confirming the organization in the Admin tree alone only proves the write table, not Worker publication; the Internal search readback is mandatory proof.
