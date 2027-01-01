# Development

[← Back to the README](../README.md)

## Build and test

```sh
python3 -m pip install PyYAML==6.0.3
python3 -m unittest discover -s tests -v
(cd gateway && ../scripts/go_in_container.py test -race ./...)
(cd gateway && ../scripts/go_in_container.py run golang.org/x/vuln/cmd/govulncheck@v1.8.0 ./...)
docker build -t headscale-cloudron-app:check .
python3 scripts/smoke_image.py --check-tsnet --check-derp --go-binary "$PWD/scripts/go_in_container.py" --image headscale-cloudron-app:check
npm ci --prefix tests/browser
npx --prefix tests/browser playwright install --with-deps chromium
node tests/browser/smoke.cjs headscale-cloudron-app:check
node tests/browser/policy-smoke.cjs headscale-cloudron-app:check
node tests/browser/transfer-smoke.cjs headscale-cloudron-app:check
node tests/browser/derp-smoke.cjs headscale-cloudron-app:check
node tests/browser/ip-versions-smoke.cjs headscale-cloudron-app:check
node tests/browser/language-smoke.cjs headscale-cloudron-app:check
docker build -t headscale-cloudron-console:check admin
export NODE_PATH="$PWD/tests/browser/node_modules"
COORD_IMAGE=headscale-cloudron-app:check ADMIN_IMAGE=headscale-cloudron-console:check RUN_BROWSER=1 python3 tests/smoke_admin_split.py
COORD_IMAGE=headscale-cloudron-app:check python3 tests/smoke_console_pairing.py
NEW_IMAGE=headscale-cloudron-app:check OLD_IMAGE=ghcr.io/jbjardine/headscale-cloudron-app:v0.29.9-2 python3 tests/smoke_upgrade.py
```

`smoke_admin_split.py` covers the older console app in `admin/`, `smoke_console_pairing.py` two copies of this app, and `smoke_upgrade.py` an update from a published image, which `CloudronVersions.json` lists as `dockerImage`.

The image smoke test enables DERP only in disposable local data, registers two SDK clients, relays packets in both directions through the packaged proxy, rejects an unknown node and checks a real STUN binding response. It repeats these checks after restart and confirms the relay's private identity persists.

The gateway's minimum Go version is declared in [`gateway/go.mod`](../gateway/go.mod); the Docker builder supplies the toolchain. Browser tests require Node 24 and Chromium. Tests use disposable local data and coordination servers and do not enroll in your real networks. In a managed cloud workspace, follow its Docker/proxy/CA instructions; the image accepts an optional BuildKit CA secret named `proxy_ca` for verified build downloads without including that CA in the final image.

HTTP is exposed on `8080`; optional embedded DERP STUN uses `3478/udp` and is disabled in the default Headscale configuration. SQLite and configuration persist under `/app/data`. Existing custom Headscale policies and configuration are preserved; the narrowly scoped legacy generated-policy migrations retain their timestamped backups.

## Screenshots

The screenshots show the packaged console with fictional data. To refresh them and the store images, install the browser test dependencies above, then run:

```sh
export NODE_PATH="$PWD/tests/browser/node_modules"
node scripts/capture_listing.cjs --docs
node scripts/render_banners.cjs
```

## Add a language

Copy `web/lang/fr.json`, translate it and add its name in `web/language.js`. `tests/test_translations.py` lists missing texts.

## Releases and updates

Two events start a release:

- **A merged pull request that raises the version.** Change `version` in `CloudronManifest.json` and add a matching section to `CHANGELOG.md`. Leave `CloudronVersions.json` alone: the release adds the catalog entry.
  The package has its own version number: raise the last part for a fix, the middle one for a feature and the first one for a breaking change. `upstreamVersion` holds the Headscale version. Releases before 1.0.0 were named after the Headscale version instead.
- **The weekly check**, every Monday at **03:17 UTC**. It looks for stable updates of the packaged Headscale series, Headscale UI, Tailscale SDK and Alpine releases, rejects downgrades, verifies SHA256 hashes and Go module checksums, and raises the last part of the version. You can also start it by hand from `main`. A new Headscale series, such as 0.30, is only reported: it can change settings or migrate the database, so it needs a pull request.

```mermaid
flowchart LR
    A[Merged version or weekly check] --> B[Prepare release]
    B -->|release/catalog-* branch| C[Build and test]
    C --> D[Image on GHCR]
    D --> E[Catalog on main]
    E --> F[Git tag and GitHub release]
```

| Workflow | Role |
| --- | --- |
| `ci.yml` | Runs the checks on pull requests |
| `build-and-validate.yml` | The checks themselves, shared by pull requests and releases |
| `autopublish-upstream.yml` | Prepares the release commit and pushes its branch |
| `release.yml` | Tests that branch, then publishes it |
| `maintain.yml` | Keeps pull requests up to date and merges minor and patch Dependabot updates, except those that edit workflows |

The checks cover the Cloudron catalog, API and security regressions, tsnet forwarding, known Go vulnerabilities, key creation and SDK enrollment in the packaged image, DERP/STUN, restart persistence, the update from the last 0.29.9 package and the way back, desktop and mobile browser flows, and workflow lint. The image that passed them is the one pushed to GHCR, before the catalog lists it, so Cloudron never offers a version without an image. An image already listed in the catalog is never replaced. `latest` follows the newest release.

If a release or a `Prepare release` run fails, an issue is opened with a link to the run. Use **Re-run failed jobs** within a day, or start `Prepare release` again. Completed steps are skipped. `Prepare release` also runs after every merge and first finishes a current version that has no GitHub release.

The packaged versions are listed in the [README](../README.md#packaged-versions). The release updates that list, so keep its format.

Checks never receive a token that can write. They run with read permissions and no saved checkout credentials, and Go SDK tests run in a container with read-only sources and no Docker socket. The image is saved before it runs, and the publishing job verifies its SHA256 digest. GitHub independently requires the `validate-and-build` check before `main` accepts the catalog commit.

`Prepare release` and `Maintain pull requests` need a private GitHub App installed only on this repository, with Contents read/write and no ruleset bypass. Store its client ID in `CATALOG_APP_CLIENT_ID` and its private key in `CATALOG_APP_PRIVATE_KEY`. A push made with the default `GITHUB_TOKEN` starts no workflow, so without the App neither release branches nor refreshed pull requests would be tested.

Cloudron's own update and backup settings control installation on a running server.
