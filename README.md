# Pi Mistral image limit

[![Test](https://github.com/andornaut/pi-mistral-image-limit/actions/workflows/test.yml/badge.svg?branch=main&event=push)](https://github.com/andornaut/pi-mistral-image-limit/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/license/MIT)

WORKAROUND for [earendil-works/pi#10162](https://github.com/earendil-works/pi/issues/10162). This package caps image payloads only for provider `mistral`, API `mistral-conversations`, and models `mistral-5-flash` and `mistral-5-nano`.

## Behavior

- At 100 or fewer images, the payload is returned unchanged.
- Above 100 images, the oldest `ceil((n - 100) / 25) * 25` image chunks become the constant text placeholder `[image omitted]`. Each request retains 76 to 100 images.
- Message order and count, IDs, tool calls, unrelated content, and the input payload are preserved. A second pass is a no-op, and appending images within one 25-image block keeps the existing prefix stable.
- Exact image-only tool text `(see attached image)` is corrected only when all images in that tool message are omitted. The `[tool error]` prefix and its following space are preserved.
- Malformed or unrecognized matching payloads throw a descriptive `TypeError`. Standalone Pi and Pi Roam report hook errors and skip the hook, so the original request fails open.

The package carries both host manifests: standalone Pi reads `pi.extensions` from `package.json`, and Pi Roam reads `plugin.json` and `worker.ts`.

## Installation

After the package is published, install it with Pi Roam running:

```sh
pi-roam plugin install npm:@andornaut/pi-mistral-image-limit
```

For standalone Pi:

```sh
pi install npm:@andornaut/pi-mistral-image-limit
```

Restart Pi Roam if the Plugins page requests it. Already-open standalone Pi sessions can use `/reload`.

## Targeted local installation

Pack and unpack the npm tarball into an isolated prefix, then install that unpacked package directory. Replace the placeholders with temporary paths; do not install into a shared agent or Pi Roam root.

```sh
npm pack --ignore-scripts --pack-destination <pack-dir>
npm install --prefix <isolated-prefix> <pack-dir>/andornaut-pi-mistral-image-limit-0.1.0.tgz

PI_OFFLINE=1 pi --agent-dir <isolated-agent-dir> install <isolated-prefix>/node_modules/@andornaut/pi-mistral-image-limit
pi-roam --dir <isolated-roam-dir> plugin install <isolated-prefix>/node_modules/@andornaut/pi-mistral-image-limit --yes
```

Verify the targeted loaded state:

```sh
PI_OFFLINE=1 pi --agent-dir <isolated-agent-dir> list
pi-roam --dir <isolated-roam-dir> plugin list --json
pi-roam --dir <isolated-roam-dir> plugin sources --json
```

The packed-install test also executes the standalone factory and loads the Roam worker contribution.

## Limitations

- Omitted older images are unavailable to the model. The placeholder preserves position, not image content.
- Pi hooks run in extension load order. Roam hooks compose in plugin folder-path order, with later additions appended. A later before-provider hook can add images after this cap.
- Standalone Pi also requires `payload.model === ctx.model.id`. Routed standalone requests can therefore be missed.
- Child sessions and subagents depend on inheriting or separately loading this package's resources.
- The validated internal pre-wire payload shape can change across Pi upgrades. Unknown shapes are reported and the hook fails open.
- Roam compaction bypasses this generation hook but sends serialized text without images, so it cannot exceed this image cap. Compaction or branching can move the prompt-cache boundary; cache keys are unchanged, so cache reuse can change.
- Roam prompt-cache warming omits payload hooks on refresh. It is inactive for the bundled `mistral-5-flash` and `mistral-5-nano` entries because neither has a prompt-cache tier, but a model override or later catalog can enable it and send uncapped images.
- This is an image-count limit only. Byte size, per-image size, and token limits remain unhandled.
- Live Mistral validation requires separate explicit approval for the call and its cost.

## Verification

```sh
scratch=$(mktemp -d)
STOCK_OUTPUT_DIR="$scratch/output" make check
```

`STOCK_OUTPUT_DIR` makes the helper use the caller's nonroot UID and create a missing output directory with caller ownership. The packed Roam test needs that UID's passwd entry for `os.userInfo()`. The gate runs in filesystem-isolated, nonroot containers with at most 4 GiB memory each. It covers static checks, boundary and adapter tests, the real pi-ai serializer with injected fetch, real pi-durable retry with unchanged stored history, packed installation and loading in both hosts, markdownlint, ShellCheck, and the npm package dry run. Provider tests are offline. See [docs/container-checks.md](docs/container-checks.md).

## Releasing

Set the new version in `package.json`, `package-lock.json` and `plugin.json`, commit it to `main` and wait for its checks. Then push a tag named after the version, which publishes to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers):

```sh
git tag -a v1.2.3 -m v1.2.3
git push origin v1.2.3
```

## License

[MIT](./LICENSE)
