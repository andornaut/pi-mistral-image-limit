# Container checks

The Make/container convention follows the other owned Pi plugins. Make invokes every check in filesystem-isolated containers.

## Commands

`make check` is the required Make target. It runs the complete verification gate in containers and fails when a check fails.

| Target       | Checks                                                                                  |
| ------------ | --------------------------------------------------------------------------------------- |
| `make check` | Static checks, unit and integration tests, markdownlint, ShellCheck and package dry run |
| `make lint`  | Static checks, markdownlint and ShellCheck                                              |
| `make test`  | Unit, real-serializer, retry and packed-install tests                                   |
| `make build` | Package dry run                                                                         |

Run the complete gate with a temporary output directory:

```sh
scratch=$(mktemp -d)
STOCK_OUTPUT_DIR="$scratch/output" make check
```

## Images

| Tool                | Image                         |
| ------------------- | ----------------------------- |
| Node and npm checks | `node:26.15.1`                |
| Markdownlint        | `node:26.15.1`                |
| ShellCheck          | `koalaman/shellcheck:v0.12.0` |

## Isolation

The shared stock helper copies selected public source into a read-only bind view. Checks that write use a writable container copy at `/work`; read-only checks mount the bind view there directly. Git metadata and credential-shaped files are excluded.

By default, container-only checks run as fixed nonroot UID:GID `19001:19001`, including tmpfs ownership. With `STOCK_OUTPUT_DIR`, the helper instead uses the caller's nonroot UID and GID for Docker and for `/work`, `/scratch` and `/tmp` tmpfs ownership, and bind-mounts the output directory at `/outputs`. It refuses UID 0 with status 2 before source or output directory creation and before Docker calls. The packed Roam test requires this mode because Pi Roam's test server calls `os.userInfo()` and the fixed UID has no passwd entry in the stock images. The helper creates a missing host output with `mkdir -p` as the caller before `docker run` and never changes the host directory's permissions. All runs retain temporary HOME and scratch storage, a read-only root filesystem, dropped capabilities and no privilege escalation. Defaults are four CPUs, 4 GiB memory, bounded processes and `nofile=256:256`. The check targets enable bridge networking for Node and Markdownlint containers. Read-only containers force no network, and the helper's default is no network.

Dependency installation uses `npm ci --maxsockets=1` to stay within the default `nofile=256:256` limit. Containers are removed after each check.

## References

- [Makefile](../Makefile) and [root helper](../tests/container/check-stock)
- [Project checks](../tests/container/checks)
- [Markdown tool manifest](../tests/container/package.json) and [lockfile](../tests/container/package-lock.json)
