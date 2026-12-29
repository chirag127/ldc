# LDC

Unofficial LenDenClub research workspace: a source-inferred Python client, thin MCP adapter, local web bridge, static portfolio UI, and portable offline analysis jobs. No account data or credentials belong in the public source.

## Website

Requires Node 24+. Install the pinned frontend dependencies with `npm ci --ignore-scripts --no-audit --no-fund` when installation is authorized.

- `npm start`: static, loopback-only preview at `http://127.0.0.1:4178`.
- `npm run build`: allowlisted static assets in `dist/`; runtime files are excluded.
- `python web_server.py --port 4179`: authenticated local API bridge and website at `http://127.0.0.1:4179`.

The frontend uses native ES modules and a locally bundled React/Recharts chart renderer. Related charts are grouped in compact responsive cards, with accessible underlying tables. Static hosting does not run Python or synchronize accounts. A static build is suitable for a root/custom-domain static host; its absolute asset paths need adjustment for a subdirectory deployment. Deployment and DNS changes require separate authorization.

The website consumes the canonical ORIZ distributable at `vendor/oriz-theme.css`, loaded before `src/styles.css` and included in the static build. Keep that vendored distributable intact; refresh it from the upstream ORIZ theme rather than maintaining a second token palette. Application styles use its semantic colors, fonts, and radii. Compact typography keeps body text at `1rem` with a `100%` root size, smaller heading scales, and tighter spacing rather than shrinking the user's browser font preference. Controls retain visible focus styling and touch-sized targets.

In the local bridge's Integration guide, pair using the one-time secret in `.runtime/web/bootstrap.secret`. Enter it only in the local password field, never in a URL, issue, or chat. Pairing grants local browser access; it does not prove upstream authentication. Upstream reads require an explicit action. Tokens remain server-side.

## Python API and MCP

The installable package is defined in `pyproject.toml`. Core dependencies are independent of MCP; `mcp` and `web` are optional extras. Use an explicitly configured credential store, not implicit environment-file discovery:

```python
from pathlib import Path
from ldc_api import DPAPICredentialStore, LenDenClient

store = DPAPICredentialStore(Path('.runtime/auth/session.dpapi'))
credentials = await store.load()
async with LenDenClient(credentials, store=store) as client:
    result = await client.get_account_balance()
```

`python mcp_server.py --credential-path <protected-session-file>` starts the stdio adapter. Installed packages also expose `ldc-mcp`. Initialization and listing do not load tokens. Tool results are bounded financial projections, not full upstream records; omitted fields and truncation are explicit.

`openapi/upstream.json` describes 19 source-inferred operations using OpenAPI 3.1. The inference evidence came from user-supplied local reference implementations that are not distributed with this repository. The owner confirmed reuse rights for those supplied references; their public provenance remains unverified and no verified public source URLs are available here. It is not an official LenDenClub specification or evidence that every operation works live. Authentication uses the upstream `Token` scheme, not Bearer. Unsupported financial writes are absent.

## Credentials and recovery

Windows storage uses current-user DPAPI with restrictive ACLs. POSIX storage uses `PosixCredentialStore(path, key_path=key_path)` with Fernet encryption, private pre-created 0700 directories, and 0600 files. Supply absolute, independent ciphertext and key paths outside published assets. Key provisioning is an explicit `await store.provision_key()` operation; launchers never create or replace keys. Both stores use encrypted atomic replacement and cross-process locking. Windows ciphertext cannot be moved to Linux for decryption.

On POSIX, pass both `--credential-path` and `--key-path` to `mcp_server.py` or `web_server.py`. MCP also accepts `LDC_CREDENTIAL_PATH` and `LDC_KEY_PATH`; explicit options take precedence. Credential loading remains lazy. The web launcher remains loopback-only. Its default local mode must not be exposed through a tunnel; hosted mode requires the separate Access-protected configuration below. The in-memory store is injectable for offline tests. Never upload keys, encrypted sessions, OTPs, tokens, refresh markers, or account snapshots to public Git or CI artifacts.

The client generates a fresh timestamp-bearing header per request. Refresh is single-flight, bounded, and shared by adapters. A durable pending-refresh marker prevents replay after uncertain outcomes, including process restart. Do not delete that marker to force a retry. A denied or uncertain refresh requires explicit recovery; scheduled jobs never request OTPs. OTPs expire and cannot serve as permanent credentials.

Observed live limitation: the official portal served HTML in place of its JavaScript/CSS assets with a CloudFront error header. A user-completed OTP was accepted, but a subsequent read returned HTTP 401. Live compatibility and complete portal navigation remain unverified. Offline test success does not remove this blocker.

## Hosted deployment preparation

`deployment/ldc.service.example` and `deployment/cloudflared-ingress.yml.example` are **prepared, inert examples**, not installed or activated services. They target only `https://ldc.chirag127.com`, with a loopback origin at `http://127.0.0.1:4179`. The systemd example assumes a separately provisioned `/opt/ldc/.venv`; preparation does not install dependencies. `/opt/ldc` (source), `/var/lib/ldc/session` (session storage), and `/etc/ldc/keys` (key storage) are neutral deployment paths, not evidence of an existing installation. Replace `REPLACE_WITH_LDC_SERVICE_ACCOUNT` in both `User=` and `Group=` with the same dedicated unprivileged local account and its same-named primary group; create them separately if absent. If substituting paths, update every corresponding unit setting and precreation step consistently, keeping session and key storage independent and outside the source checkout. No service start/restart, tunnel change, DNS change, or deployment is implied by these files.

Before any separately authorized activation:

1. Review the hosted launcher and its authentication boundary. Keep the default local-pairing mode private. Run the hosted service as the dedicated unprivileged account substituted for `REPLACE_WITH_LDC_SERVICE_ACCOUNT`, with the source checkout and required web assets at `/opt/ldc` and its separately provisioned virtual environment at `/opt/ldc/.venv`. Keep source and virtual-environment files administrator-owned and not writable by the service account: directories and executables 0755, other files 0644, except for the private runtime paths below. The unit explicitly selects `--hosted`, `--access-issuer`, and `--access-audience`; replace its issuer placeholder with `https://<actual-team-name>.cloudflareaccess.com` and its audience placeholder with the same application AUD tag configured in the ingress example. The launcher still binds only `127.0.0.1` and does not trust proxy headers. Hosted requests require a validated `Cf-Access-Jwt-Assertion`, the exact public Host, and the exact HTTPS Origin for POST requests; the ingress sets `httpHostHeader: ldc.chirag127.com`. Do not expose port 4179 on a public interface or forward it from outside the VPS.
2. Pre-create independent owner-only directories `/var/lib/ldc/session` for `/var/lib/ldc/session/session.enc` (encrypted session) and `/etc/ldc/keys` for `/etc/ldc/keys/session.key` (encryption key). These paths are outside the website checkout. Use 0700 for both directories and 0600 for provisioned files, owned by the account and group substituted for `REPLACE_WITH_LDC_SERVICE_ACCOUNT`, without symlinks. Pre-create `/var/lib/ldc` and `/etc/ldc` as administrator-owned 0755 parent directories, not writable by the service account. Provision the POSIX key explicitly through `PosixCredentialStore.provision_key()` as the service account in an authorized local operation; the service must not generate or replace it. Do not pre-create empty key or session files. Authorize any session provisioning separately; Windows DPAPI ciphertext is not portable to Linux. Never place secret contents in the unit, tunnel configuration, repository, command line, or logs.
3. Configure a Cloudflare Access self-hosted application for exactly `ldc.chirag127.com` with an explicit authorized-user policy and no Bypass policy. Populate the ingress example's `teamName` with the actual Zero Trust team name and `audTag` with that application's audience tag. `originRequest.access.required: true` is mandatory: `cloudflared` must validate Access JWTs before forwarding requests, not merely pass identity headers. Do not omit this block or substitute an unprotected ingress rule.
4. Use a separately approved dedicated tunnel and protect its credential JSON at `/etc/cloudflared/ldc-tunnel.json` for the tunnel service account. Replace the tunnel UUID and Access placeholders locally; none are credentials supplied by this repository. This is a locally managed tunnel configuration example, not a remotely managed tunnel mutation. Do not overwrite a shared tunnel configuration or alter unrelated routes. The final `http_status:404` rule deliberately rejects unmatched hostnames.
5. Review the unit's filesystem restrictions and pre-create `/opt/ldc/.runtime` and `/opt/ldc/.runtime/web` as 0700 directories owned by the account and group substituted for `REPLACE_WITH_LDC_SERVICE_ACCOUNT`; use the same ownership and 0700 mode for `/var/lib/ldc/session`. Only `/opt/ldc/.runtime/web` and `/var/lib/ldc/session` are writable persistent paths allowed by the example unit. Runtime secret/session files must be 0600; retain `UMask=0077`. The key directory remains read-only to the running service under `ProtectSystem=strict`. The launcher writes its one-time pairing secret at `/opt/ldc/.runtime/web/bootstrap.secret`; there is no bootstrap-path override. Access admission does not replace application pairing: transfer that secret only through a separately authorized private channel and enter it in the site's password field, never a URL or log. Before activation, independently validate the populated tunnel configuration, exact hostname matching, systemd unit, loopback binding, browser session/CSRF behavior, and Access rejection of unauthenticated or unauthorized requests. Those checks have **not** been performed by preparing these examples. Activation, DNS routing, tunnel operation, and live Access denial remain **unverified** and require separate authorization.

Schema sources: Cloudflare's [origin parameters / Access settings](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#access-settings) specify `access.required`, `teamName`, and the `audTag` list; its [locally managed configuration reference](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/) specifies hostname ingress and the final catch-all rule. Access protects the hosted application; it does not authenticate an upstream LenDenClub account or remove the live compatibility limitation above.

## Analysis and automation

### One protected portfolio database

The API-backed website reads one private SQLite portfolio database on the protected Oracle VPS, outside published web assets. Configure the bridge with `--portfolio-db` and an absolute database path outside the static root. The database retains original capture payloads, matching private identities, provenance, and capture-scoped observations. Never place this database, raw records, or provenance in public Git, static assets, or CI artifacts.

The Portfolio database control automatically loads the latest recorded balances and historical evidence into one workspace. There is no month picker. Refresh reloads the database; Reload portfolio explicitly refreshes the workspace. Both current and historical snapshot/identity pairs must validate before replacing browser data. A failed load leaves the previous workspace unchanged.

One database does not mean summing overlapping captures. Current balances use the latest capture only; older outcomes and repayment evidence remain clearly dated. Source IDs are preserved, but snapshot-local observation IDs do not establish cross-date loan identity. No fuzzy matching by name, amount, or date is performed. Missing identifiers, cash flows, and completeness evidence remain unknown.

Hosted reads require the existing verified Cloudflare Access boundary; local reads require browser pairing. Database reads never call the upstream API. Snapshot responses are limited to 5 MiB and separate identity responses to 10 MiB. Static hosting continues to support manual in-memory imports only.

Manual import clears the database context in the browser without uploading records. Clear session cancels pending loads and removes browser data, not the protected database; a later refresh loads it again. Private identities remain separate from snapshot/report exports, while exact source loan IDs retained by snapshots remain private account data.

To migrate existing authorized captures, place each generation's original `snapshot.json` and `identity.json`, plus `provenance.json` when available, under `november/` and `october/` in one private input directory outside the web root. Missing provenance remains explicitly unknown. Create a separate private output directory first, then run:

```sh
python scripts/migrate-portfolio.py --dataset-dir /private/captures --output /private/portfolio/portfolio.sqlite
```

Migration and bridge startup require Node for the existing normalization and exact-identity validators, and Python SQLite support for `deserialize`. Migration refuses an existing output, retains original payload bytes and capture-scoped observations, and publishes atomically. Exit code 2 means publication occurred but final cleanup or durability confirmation failed: inspect the existing output rather than retrying or overwriting it. Keep original captures as private backups. Launch the web bridge with `--portfolio-db /private/portfolio/portfolio.sqlite`. The authenticated API exposes `/api/portfolio` and `/api/portfolio/{current,history}/{snapshot,identity}`; old dataset routes are removed. The service pins a validated database image at startup, so replacing the database requires restarting only the LDC service.

### Import and explicitly reconcile selected parts

Each JSON file contains one authorized snapshot in `ldc-analysis/v1`, `ldc-portfolio-capture/v1`, or minimized `schemaVersion: 1` format. Paste imports accept one snapshot. In the browser file picker, choose one file or explicitly select and confirm up to 100 files together to reconcile active and closed exports. Files are limited to 5 MiB each; a reconciled selection is limited to 10,000 input loan rows in total, including repeated rows, and 100,000 actual cash flows. A loan may contain at most 1,000 flows.

Reconciliation is a union of selected loan records, **not a merge of historical balances**:

- Disjoint loan IDs are retained. Repeated IDs count once only when their normalized records are exactly equivalent. Conflicting repeated IDs reject the entire selection; no latest-record guess, field blending, or summing of cumulative receipts and balances occurs.
- A new import replaces the current selection; it is never implicitly added to existing session data. To compare exports with different observations for the same loan, import them separately rather than reconciling them as portfolio parts.
- The import report shows each selected source's scope, capture date, completeness declaration, and input, unique, and duplicate counts. Reconciled selections always have unconfirmed overall completeness, even when every source declares itself complete. Differing or absent capture dates leave common freshness unknown.
- Browser imports remain in memory; reload clears them. Unrecognized fields are removed, but retained loan IDs, financial values, coarse demographics, and downloaded snapshots are still private. Parser minimization does not make an account export safe to publish.

### Private identities and downloads

Normalized historical loan IDs intentionally retain the exact source loan IDs for reconciliation. They are not anonymized: snapshot exports retain them, and loan-level chart labels and report exports can also contain them. Do not treat source loan IDs as excluded from analytics exports.

Borrower-name linkage is imported separately through the optional private repayment ledger, after importing its one matching dated snapshot. The linkage must cover that snapshot exactly and match its capture timestamp; reconciled selections are not supported. The separate linkage is held in browser memory and is not automatically included in snapshot, report, or chart exports. Source-supplied names may be placeholders and are not independently verified. Snapshot-local observation IDs are positions, not authoritative loan or borrower identities, and do not establish cross-date borrower matches.

Snapshot and report downloads are **private account artifacts, never public artifacts**. Keep them, chart downloads, and identity linkage files outside published assets, public repositories, and public CI artifacts. Keeping names separate, minimizing fields, or suppressing small groups does not anonymize retained IDs or financial evidence.

### Insights, charts, and observed outcomes

The Overview presents descriptive insight cards for reported principal, receipts, fees, earnings, outstanding exposure, principal recovery, delinquency coverage, usable funding history, closed-loan XIRR, and eligible observed NPA labels. Cards and charts use the **current filtered loan scope** and expose missing-input limitations. Partial monetary totals use known values only; missing does not mean zero. Mixed currencies, including a mix of specified and unspecified currencies, disable monetary results rather than applying an assumed conversion. If all currencies are unspecified, the source must establish common units before interpreting amounts.

Keyboard-accessible category tabs present a deliberately curated set of useful exposure, recovery, risk, historical-outcome, and coverage charts. Tabs organize questions rather than increasing the chart count. Historical charts use their own dated capture, never current balances. Every chart retains an accessible underlying table. Missing or suppressed data is identified rather than replaced with synthetic series. Loan concentration is not borrower concentration.

The analysis date cuts off actual cash flows and eligible outcome observations; it does **not** reconstruct historical balances or age supplied DPD. XIRR uses actual dated signed cash flows and ACT/365, with a funding outflow on or before the first receipt for every included loan. Missing funding histories, ambiguous cash-flow signs or roots, and incompatible currencies make it unavailable. Forecasts, quoted APR, and underwriting heuristics are not actual returns; outstanding balances are not fabricated terminal cash flows. Open-loan cash-flow returns describe incomplete loan lives, not total investment performance.

Observed NPA comparisons require an explicit boolean NPA label, a valid observation date on or before the analysis date, and a supplied non-predictive source. Missing, invalid, future, predicted, forecast, or proxy labels are excluded from the denominator, never treated as non-NPA. Supplied DPD, even above 90 days, does not establish lifetime NPA. Comparisons use only supplied coarse age bands, income bands, gender, and borrower type; nothing is inferred from names or identifiers, and demographics are not lending decision rules.

NPA rates divide observed NPA loans by **known eligible outcomes**, not all loans in a group. NPA counts and rates are suppressed below 10 known outcomes, including overall, cohort, and demographic results; total and label-coverage counts remain visible. Unknown demographic labels form a separate group. Suppression is a display safeguard, not an anonymization or publication guarantee. These are descriptive associations, not causal evidence, borrower rankings, or lending advice: selection, follow-up duration, and label coverage can differ between groups.

The analysis engine retains supported dimension/metric comparisons for offline research; the main workspace displays only the curated useful subset. There is no chart-count target. Each comparison displays at most 24 groups, combining excess groups rather than discarding their rows and retaining missing labels separately.

Recovery, receipts, earnings, interest, and fee ratios use ratios of sums on the same matched rows, not averages of individual loan ratios. Only finite numerators and finite strictly positive denominators qualify. Signed losses and rebates are preserved, and fees are not deducted again from supplied net amounts. These snapshot ratios are not annualized returns or forecasts. Historical comparisons do not identify a guaranteed optimal lending strategy or guarantee maximal future ROI.

### Offline runner and automation

For an authorized local conversion, supply absolute paths to the source and companion files and a new generation directory directly under this checkout's `.runtime/imports`. For example, with a checkout at `C:/path/to/ldc`:

```sh
node scripts/convert-local-portfolio.mjs --format history --input "C:/private/source.json" --companion "C:/private/companion.json" --output "C:/path/to/ldc/.runtime/imports/history-generation-1"
```

Replace these example paths with your local paths; use `--format current` for the current-capture adapter. `--output` names a new directory, not a `.json` file. The converter publishes `snapshot.json`, `identity.json`, and `provenance.json` together by a single directory rename and rejects an existing destination. Choose a new generation name for each conversion. All three files remain private; import `snapshot.json` first and its matching `identity.json` separately in Loan ledger. Provenance can contain private source paths and must not be published.

The analysis CLI analyzes one snapshot per run; the browser's explicit multi-file reconciliation is not an implicit CLI history merge.

```sh
node scripts/analyze-snapshot.mjs --input snapshot.json --output .job-output/report.json --as-of 2025-01-01
```

Create the output directory first. The runner is offline-only, bounds input, locks its output, and publishes atomically. It returns sanitized machine-readable status and nonzero failure codes. Never treat pseudonymized financial reports as safe to publish.

`automation/` contains inert GitHub Actions, GitLab, Jenkins, and cron examples using the same CLI and a synthetic fixture. They are not installed schedules. Live extraction, hosted secret storage, and private artifact retention require separate setup and verification. Public source visibility alone does not make account automation safe.

## Checks

- `npm run check`
- `node --test tests/server.test.mjs tests/openapi.test.mjs tests/jobs.test.mjs`
- `python -m unittest discover -s tests -p 'test_*.py'`

Tests use synthetic inputs/injected transports. Real account access, browser interoperability, scheduler activation, and deployment are separate acceptance steps.

## Publication boundary

Publish only reviewed source, synthetic fixtures, and documentation. `.runtime/`, `.env*`, captures, databases, reports, and `.job-output/` stay local. The default local web bridge must not be exposed by a tunnel. The hosted deployment examples remain inert until the separate Access/TLS, filesystem, authentication, and activation prerequisites above are satisfied; source preparation alone is not evidence of a live protected deployment.

### Standalone source packaging

The public source destination is [github.com/chirag127/ldc](https://github.com/chirag127/ldc). This local LDC directory has no independent Git root. **Never publish the enclosing hub's Git history, repository metadata, or unrelated files.** Source publication uses the separately authorized, sanitized standalone checkout, not a push from the current directory or an archive of its ancestor repository.

Prepare a new empty staging directory outside the hub and copy only an explicitly reviewed file manifest: application and API source, dependency manifests and lockfiles, the canonical vendored theme, the source-inferred OpenAPI document, required build/launcher scripts, synthetic tests and fixtures, inert automation/deployment examples, and approved documentation and licensing files. Inspect individual files rather than recursively copying the workspace; reject symlinks or links escaping the selection. Exclude all `.git` metadata, installed dependencies, virtual environments, build output, private imports, account exports, borrower records, credentials, financial reports, and runtime state. The static asset build's allowlist produces a website bundle, not a complete standalone Python/MCP source package.

`.gitignore` is defense in depth, not an export manifest or a secrets filter. It excludes named runtime/import/report directories, environment files, logs, caches, build output, DPAPI files, and databases, but arbitrary JSON exports or encryption key/session filenames elsewhere are not universally covered. `.env.example` is explicitly excepted and needs content review. Ignore rules do not remove existing history or already tracked data. Review the selected content and generated archive for secrets, personal information, account data, private paths, provenance, and redistribution rights before creating any fresh standalone repository. Only after that review and publication approval should a new independent history be created in the staging directory and sent to the intended remote. No repository initialization or publication is implied here.

### Remaining activation gates

- **Public source:** a reviewed standalone manifest/export and a secrets, privacy, and licensing review remain prerequisites. Do not reuse hub history. Public visibility must not expose private import fixtures or CI artifacts.
- **Hosted website/API:** populate the inert examples privately, provision protected POSIX key/session storage, establish the exact-host Access application and dedicated tunnel, and independently validate Access denial, TLS, filesystem restrictions, loopback binding, pairing, browser sessions, and CSRF. Service installation/start, DNS routing, and tunnel activation require separate authorization; examples are not a running deployment.
- **MCP:** install/register the stdio adapter only in the approved client environment with explicit protected credential paths. Verify initialization and bounded tool results separately from upstream account reads. A static website or Access-protected web route does not install or expose the stdio MCP adapter.
- **Account reads and automation:** resolve the observed upstream authentication/portal compatibility limitation before claiming live synchronization. Session provisioning, schedules, private report retention, and live extraction require their own authorization and acceptance; no OTP-driven scheduled recovery is provided.
