import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type {
  BeforeProviderRequestEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { GenerationHooks } from "@earendil-works/pi-roam/v1/worker";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const PACKAGE_NAME = "@andornaut/pi-mistral-image-limit";
const PLUGIN_NAME = "andornaut.mistral-image-limit";
const REQUIRED_PACKED_FILES = [
  "pi.ts",
  "worker.ts",
  "plugin.ts",
  "mistral-image-limit.ts",
  "package.json",
  "plugin.json",
  "README.md",
  "LICENSE",
];
const PACK_TOOLING_FILES = [
  ".gitignore",
  ".husky/pre-commit",
  ".lintstagedrc",
  ".markdownlint-cli2.yaml",
  ".nvmrc",
  "Makefile",
  "eslint.config.base.mjs",
  "eslint.config.mjs",
  "package-lock.json",
  "tsconfig.json",
];
const ENVIRONMENT_KEYS = [
  "TMPDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "NODE_COMPILE_CACHE",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_OFFLINE",
  "PI_ROAM_FACET_CACHE",
  "PI_ROAM_TEST_WORKER_CACHE",
  "npm_config_cache",
  "npm_config_userconfig",
  "NPM_CONFIG_CACHE",
  "NPM_CONFIG_USERCONFIG",
] as const;

interface CommandResult {
  stdout: string;
  stderr: string;
}

interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

interface PackedPackage {
  filename: string;
  files: Array<{ path: string }>;
}

interface Chunk {
  type: string;
  imageUrl?: string;
  text?: string;
  [key: string]: unknown;
}

interface Message {
  role: string;
  content?: Chunk[];
  [key: string]: unknown;
}

interface Payload {
  model: string;
  messages: Message[];
  [key: string]: unknown;
}

interface RoamPaths {
  config: string;
  data: string;
  plugins: string[];
  sources: string;
}

interface RoamPluginRow {
  name: string;
  state: string;
}

interface RoamSourceRow {
  source: string;
  repository: string;
  plugins: string[];
  state: { kind: string };
}

function packageRoot(specifier: string, name: string): string {
  let directory = dirname(fileURLToPath(import.meta.resolve(specifier)));
  for (;;) {
    const manifestPath = join(directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        name?: unknown;
      } | null;
      if (manifest?.name === name) {
        return directory;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error(`Cannot locate the installed ${name} package`);
    }
    directory = parent;
  }
}

const PI_CLI = join(
  packageRoot(
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-coding-agent",
  ),
  "dist",
  "bundle",
  "cli.js",
);
const ROAM_CLI = join(
  packageRoot("@earendil-works/pi-roam/v1", "@earendil-works/pi-roam"),
  "dist",
  "pi-roam.js",
);

function offlineEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...extra,
    PI_OFFLINE: "1",
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    NO_COLOR: "1",
    TERM: "dumb",
  };
}

function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        encoding: "utf8",
        timeout: options.timeout ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const out = String(stdout);
        const err = String(stderr);
        if (error) {
          reject(
            new Error(
              `Command failed: ${command} ${args.join(" ")}\n${error.message}\nstdout:\n${out}\nstderr:\n${err}`,
            ),
          );
          return;
        }
        resolvePromise({ stdout: out, stderr: err });
      },
    );
  });
}

function jsonOutput(result: CommandResult): unknown {
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch (error) {
    throw new Error(
      `Expected JSON output: ${String(error)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

function imagePayload(count: number): Payload {
  return {
    model: "mistral-5-flash",
    messages: [
      {
        role: "user",
        content: Array.from({ length: count }, (_, index) => ({
          type: "image_url",
          imageUrl: `image-${index}`,
        })),
      },
    ],
  };
}

function imageCount(payload: unknown): number {
  assert.ok(typeof payload === "object" && payload !== null);
  const messages = (payload as { messages?: unknown }).messages;
  assert.ok(Array.isArray(messages));
  let count = 0;
  for (const message of messages) {
    if (typeof message !== "object" || message === null) {
      continue;
    }
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const chunk of content) {
      if (
        typeof chunk === "object" &&
        chunk !== null &&
        (chunk as { type?: unknown }).type === "image_url"
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function provideOsIdentity(homedir: string): () => void {
  const original = os.userInfo;
  try {
    original();
    return () => undefined;
  } catch {
    // Pi Roam's test server needs an identity when the UID has no passwd entry.
    os.userInfo = (() => ({
      username: "packed-install",
      uid: process.getuid?.() ?? -1,
      gid: process.getgid?.() ?? -1,
      shell: "",
      homedir,
    })) as typeof os.userInfo;
    syncBuiltinESMExports();
    return () => {
      os.userInfo = original;
      syncBuiltinESMExports();
    };
  }
}

test(
  "the packed package installs and loads in standalone Pi and isolated Pi Roam",
  { timeout: 120_000 },
  async () => {
    const temp = await mkdtemp(
      join(tmpdir(), "pi-mistral-image-limit-packed-"),
    );
    const savedEnvironment = ENVIRONMENT_KEYS.map(
      (key) => [key, process.env[key]] as const,
    );
    const originalFetch = globalThis.fetch;
    let restoreOsIdentity: () => void = () => undefined;

    try {
      const packDir = join(temp, "pack");
      const prefix = join(temp, "npm-prefix");
      const agentDir = join(temp, "standalone-agent");
      const standaloneCwd = join(temp, "standalone-cwd");
      const roamDir = join(temp, "roam");
      const isolatedHome = join(temp, "home");
      const xdgRoot = join(temp, "xdg");
      const npmCache = join(temp, "npm-cache");
      const npmrc = join(temp, "npmrc");
      const compileCache = join(temp, "compile-cache");
      const runtimeDir = join(temp, "runtime");
      const sessionDir = join(temp, "sessions");
      await Promise.all(
        [
          packDir,
          prefix,
          agentDir,
          standaloneCwd,
          roamDir,
          isolatedHome,
          join(xdgRoot, "config"),
          join(xdgRoot, "data"),
          join(xdgRoot, "state"),
          join(xdgRoot, "cache"),
          npmCache,
          compileCache,
          runtimeDir,
          sessionDir,
        ].map((directory) =>
          mkdir(directory, { recursive: true, mode: 0o700 }),
        ),
      );
      await writeFile(npmrc, "", { mode: 0o600 });

      process.env.TMPDIR = temp;
      process.env.TEMP = temp;
      process.env.TMP = temp;
      process.env.HOME = isolatedHome;
      process.env.USERPROFILE = isolatedHome;
      process.env.XDG_CONFIG_HOME = join(xdgRoot, "config");
      process.env.XDG_DATA_HOME = join(xdgRoot, "data");
      process.env.XDG_STATE_HOME = join(xdgRoot, "state");
      process.env.XDG_CACHE_HOME = join(xdgRoot, "cache");
      process.env.XDG_RUNTIME_DIR = runtimeDir;
      process.env.NODE_COMPILE_CACHE = compileCache;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
      process.env.PI_OFFLINE = "1";
      delete process.env.PI_ROAM_FACET_CACHE;
      delete process.env.PI_ROAM_TEST_WORKER_CACHE;
      process.env.npm_config_cache = npmCache;
      process.env.npm_config_userconfig = npmrc;
      process.env.NPM_CONFIG_CACHE = npmCache;
      process.env.NPM_CONFIG_USERCONFIG = npmrc;

      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new Error(
          "Network access is disabled in the packed-install test",
        );
      };

      const packResult = await run(
        "npm",
        [
          "pack",
          "--json",
          "--ignore-scripts",
          "--pack-destination",
          packDir,
          PROJECT_ROOT,
        ],
        { cwd: PROJECT_ROOT, env: offlineEnv(), timeout: 45_000 },
      );
      const packedValue = jsonOutput(packResult);
      assert.ok(Array.isArray(packedValue));
      assert.equal(packedValue.length, 1);
      const packed = packedValue[0] as PackedPackage;
      assert.equal(typeof packed.filename, "string");
      assert.ok(Array.isArray(packed.files));
      const tarball = resolve(packDir, packed.filename);
      assert.ok(existsSync(tarball), "npm pack did not create its tarball");
      const packedFiles = packed.files.map((file) => file.path);
      for (const required of REQUIRED_PACKED_FILES) {
        assert.ok(packedFiles.includes(required), `Missing packed ${required}`);
      }
      const excluded = packedFiles.filter(
        (path) =>
          /(^|\/)(?:test|tests|docs)(?:\/|$)/.test(path) ||
          path.includes("container") ||
          path.startsWith("node_modules/") ||
          PACK_TOOLING_FILES.includes(path),
      );
      assert.deepEqual(excluded, [], "Tests or tooling entered the tarball");

      await run(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--omit=dev",
          "--legacy-peer-deps",
          "--no-audit",
          "--no-fund",
          "--offline",
          "--no-package-lock",
          "--prefix",
          prefix,
          tarball,
        ],
        { cwd: temp, env: offlineEnv(), timeout: 45_000 },
      );
      const installedDir = join(
        prefix,
        "node_modules",
        ...PACKAGE_NAME.split("/"),
      );
      assert.ok(existsSync(join(installedDir, "pi.ts")));
      assert.ok(existsSync(join(installedDir, "worker.ts")));
      assert.ok(existsSync(join(installedDir, "plugin.ts")));
      assert.ok(existsSync(join(installedDir, "plugin.json")));
      const installedManifest = JSON.parse(
        await readFile(join(installedDir, "package.json"), "utf8"),
      ) as { pi?: { extensions?: unknown } };
      assert.deepEqual(installedManifest.pi?.extensions, ["./pi.ts"]);

      const piArgs = (args: readonly string[]): string[] => [
        PI_CLI,
        "--agent-dir",
        agentDir,
        ...args,
      ];
      await run(process.execPath, piArgs(["install", installedDir]), {
        cwd: standaloneCwd,
        env: offlineEnv({ PI_CODING_AGENT_DIR: agentDir }),
        timeout: 30_000,
      });
      const listResult = await run(process.execPath, piArgs(["list"]), {
        cwd: standaloneCwd,
        env: offlineEnv({ PI_CODING_AGENT_DIR: agentDir }),
        timeout: 30_000,
      });
      assert.ok(
        listResult.stdout.includes("pi-mistral-image-limit"),
        `pi list omitted the packed package:\n${listResult.stdout}\n${listResult.stderr}`,
      );
      const settings = JSON.parse(
        await readFile(join(agentDir, "settings.json"), "utf8"),
      ) as { packages?: unknown };
      const packages = settings.packages;
      assert.ok(Array.isArray(packages));
      assert.ok(
        packages.some((entry: unknown) => {
          const source =
            typeof entry === "string"
              ? entry
              : (entry as { source?: unknown }).source;
          return (
            typeof source === "string" &&
            source.includes("pi-mistral-image-limit")
          );
        }),
        "The isolated standalone settings omit the packed package",
      );

      const { DefaultResourceLoader } =
        await import("@earendil-works/pi-coding-agent");
      const loader = new DefaultResourceLoader({
        cwd: standaloneCwd,
        agentDir,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      assert.deepEqual(loaded.errors, [], "Standalone loader errors");
      const extension = loaded.extensions.find(
        (candidate) =>
          resolve(candidate.resolvedPath) ===
          resolve(join(installedDir, "pi.ts")),
      );
      assert.ok(extension, "The packed standalone extension did not load");
      const handlers = extension.handlers.get("before_provider_request");
      assert.equal(handlers?.length, 1);
      const handler = handlers?.[0];
      assert.ok(handler, "No before_provider_request handler registered");
      const payload = imagePayload(101);
      const event: BeforeProviderRequestEvent = {
        type: "before_provider_request",
        payload,
      };
      const context = {
        model: {
          provider: "mistral",
          api: "mistral-conversations",
          id: "mistral-5-flash",
        },
      } as unknown as ExtensionContext;
      const transformed = await handler(event, context);
      assert.equal(imageCount(transformed), 76);
      assert.equal(imageCount(payload), 101);

      const pathsResult = await run(
        process.execPath,
        [ROAM_CLI, "--dir", roamDir, "paths", "--json"],
        { cwd: standaloneCwd, env: offlineEnv(), timeout: 30_000 },
      );
      const roamPaths = jsonOutput(pathsResult) as RoamPaths;
      assert.equal(roamPaths.config, roamDir);
      assert.equal(roamPaths.data, roamDir);
      assert.deepEqual(roamPaths.plugins, [join(roamDir, "plugins")]);

      const checkResult = await run(
        process.execPath,
        [ROAM_CLI, "plugin", "check", installedDir, "--json"],
        { cwd: standaloneCwd, env: offlineEnv(), timeout: 30_000 },
      );
      const findings = jsonOutput(checkResult);
      assert.ok(Array.isArray(findings));
      assert.deepEqual(
        findings.filter(
          (finding: unknown) =>
            (finding as { level?: unknown }).level === "error",
        ),
        [],
        "Pi Roam reported packed plugin check errors",
      );

      restoreOsIdentity = provideOsIdentity(isolatedHome);
      const { testPlugin, testServer } =
        await import("@earendil-works/pi-roam/v1/testing");
      const { BACKGROUND_CONTEXT, defineFacet } =
        await import("@earendil-works/pi-roam/v1");
      const { GenerationTask } =
        await import("@earendil-works/pi-roam/v1/worker");
      const { HarnessPlugins } =
        await import("@earendil-works/pi-roam/v1/worker/harness");
      const harnessPluginsStub = {
        name: "pi.harness",
        facet: defineFacet((host) => {
          host.serve(HarnessPlugins, {
            compose: (table) =>
              new Map(
                table.flatMap(({ plugin, value }) =>
                  value.map(
                    (extension) =>
                      [extension.name, { value: extension, plugin }] as const,
                  ),
                ),
              ),
          });
        }),
      };
      const server = await testServer(
        { dataDir: roamDir, idleMs: 1000 },
        BACKGROUND_CONTEXT,
      );
      try {
        await run(
          process.execPath,
          [
            ROAM_CLI,
            "--dir",
            roamDir,
            "plugin",
            "install",
            installedDir,
            "--yes",
          ],
          { cwd: standaloneCwd, env: offlineEnv(), timeout: 60_000 },
        );

        const roamListResult = await run(
          process.execPath,
          [ROAM_CLI, "--dir", roamDir, "plugin", "list", "--json"],
          { cwd: standaloneCwd, env: offlineEnv(), timeout: 30_000 },
        );
        const roamList = jsonOutput(roamListResult) as {
          v: number;
          plugins: RoamPluginRow[];
        };
        assert.equal(roamList.v, 1);
        assert.ok(Array.isArray(roamList.plugins));
        const pluginRow = roamList.plugins.find(
          (row) => row.name === PLUGIN_NAME,
        );
        assert.ok(pluginRow, "Pi Roam did not list the packed plugin");
        assert.equal(pluginRow.state, "loaded");

        const sourcesResult = await run(
          process.execPath,
          [ROAM_CLI, "--dir", roamDir, "plugin", "sources", "--json"],
          { cwd: standaloneCwd, env: offlineEnv(), timeout: 30_000 },
        );
        const sources = jsonOutput(sourcesResult) as {
          v: number;
          sources: RoamSourceRow[];
        };
        assert.equal(sources.v, 1);
        assert.ok(Array.isArray(sources.sources));
        const sourceRow = sources.sources.find((row) =>
          row.plugins.includes(PLUGIN_NAME),
        );
        assert.ok(sourceRow, "Pi Roam did not list the packed plugin source");
        assert.equal(sourceRow.state.kind, "ready");
        assert.ok(sourceRow.source.startsWith("dir:"));
        const sourceLink = join(roamPaths.sources, sourceRow.repository);
        assert.equal(
          await realpath(sourceLink),
          await realpath(installedDir),
          "The Roam source does not resolve to the packed installation",
        );

        const tested = await testPlugin(
          sourceLink,
          {
            kind: "worker",
            session: "packed-install" as SessionId,
            idleMs: 1000,
            stubs: [harnessPluginsStub],
          },
          BACKGROUND_CONTEXT,
        );
        try {
          assert.deepEqual(tested.errors, [], "Roam worker loader errors");
          const extensions = await tested.host.registry(
            HarnessPlugins,
            BACKGROUND_CONTEXT,
          );
          const workerExtension = extensions.value.get(
            `${PLUGIN_NAME}.worker`,
          )?.value;
          assert.ok(
            workerExtension,
            "The loaded worker made no HarnessPlugins contribution",
          );
          const generation = (workerExtension.hooks ?? []).find(
            (hook) => hook.task === GenerationTask.definition.name,
          );
          assert.ok(
            generation,
            "The loaded worker made no GenerationTask contribution",
          );
          const beforeProviderRequest = (
            generation.handlers as Pick<
              GenerationHooks,
              "beforeProviderRequest"
            >
          ).beforeProviderRequest;
          assert.equal(typeof beforeProviderRequest, "function");
          const packedPayload = imagePayload(101);
          const packedResult = await beforeProviderRequest(
            {
              model: {
                provider: "mistral",
                api: "mistral-conversations",
                id: "mistral-5-flash",
              } as Parameters<
                GenerationHooks["beforeProviderRequest"]
              >[0]["model"],
              payload: packedPayload,
            },
            {} as Parameters<GenerationHooks["beforeProviderRequest"]>[1],
            BACKGROUND_CONTEXT,
          );
          assert.ok(packedResult);
          assert.equal(imageCount(packedResult.payload), 76);
          assert.equal(imageCount(packedPayload), 101);
        } finally {
          await tested.close(BACKGROUND_CONTEXT);
        }
      } finally {
        await server.close(BACKGROUND_CONTEXT);
      }
      assert.equal(fetchCalls, 0, "Loading made a fetch call");
    } finally {
      restoreOsIdentity();
      // The test has no concurrent fetch writers; restore its stub after loaders close.
      // eslint-disable-next-line require-atomic-updates
      globalThis.fetch = originalFetch;
      for (const [key, value] of savedEnvironment) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      await rm(temp, { recursive: true, force: true });
    }
  },
);
