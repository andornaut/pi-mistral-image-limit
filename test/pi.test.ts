import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type BeforeProviderRequestEvent,
  createExtensionRuntime,
  type Extension,
  type ExtensionActions,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionContextActions,
  type ExtensionError,
  ExtensionRunner,
} from "@earendil-works/pi-coding-agent";

import { MISTRAL_IMAGE_PLACEHOLDER } from "../mistral-image-limit.ts";
import registerPiExtension, { handleBeforeProviderRequest } from "../pi.ts";

interface Chunk {
  type: string;
  text?: string;
  imageUrl?: string;
  [key: string]: unknown;
}

interface Message {
  role: string;
  content?: string | Chunk[];
  [key: string]: unknown;
}

interface Payload {
  model: string;
  messages: Message[];
  [key: string]: unknown;
}

const MATCHING_MODEL = {
  provider: "mistral",
  api: "mistral-conversations",
  id: "mistral-5-flash",
};

function ctxWith(model: unknown): ExtensionContext {
  return { model } as unknown as ExtensionContext;
}

function eventWith(payload: unknown): BeforeProviderRequestEvent {
  return { type: "before_provider_request", payload };
}

function runHandler(payload: unknown, model: unknown): unknown {
  return handleBeforeProviderRequest(eventWith(payload), ctxWith(model));
}

function extensionWith(
  path: string,
  handler: typeof handleBeforeProviderRequest,
): Extension {
  const handlers = new Map([["before_provider_request", [handler]]]);
  return {
    path,
    resolvedPath: path,
    sourceInfo: {
      path,
      source: "test",
      scope: "temporary",
      origin: "top-level",
    },
    handlers: handlers as unknown as Extension["handlers"],
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };
}

function runnerWith(extensions: Extension[], model: unknown): ExtensionRunner {
  type RunnerArguments = ConstructorParameters<typeof ExtensionRunner>;
  const runner = new ExtensionRunner(
    extensions,
    createExtensionRuntime(),
    "/",
    {} as unknown as RunnerArguments[3],
    {} as unknown as RunnerArguments[4],
  );
  const contextActions: ExtensionContextActions = {
    getModel: () => model as ReturnType<ExtensionContextActions["getModel"]>,
    getScopedModels: () => [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  };
  runner.bindCore({} as unknown as ExtensionActions, contextActions);
  return runner;
}

function imageChunks(count: number): Chunk[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "image_url",
    imageUrl: `image-${index}`,
  }));
}

function imagePayload(count: number, model = "mistral-5-flash"): Payload {
  return {
    model,
    messages: [{ role: "user", content: imageChunks(count) }],
  };
}

function contentChunks(message: Message): Chunk[] {
  const content = message.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return content;
}

function countImages(payload: Payload): number {
  let count = 0;
  for (const message of payload.messages) {
    for (const chunk of contentChunks(message)) {
      if (chunk.type === "image_url") {
        count += 1;
      }
    }
  }
  return count;
}

function countPlaceholders(payload: Payload): number {
  let count = 0;
  for (const message of payload.messages) {
    for (const chunk of contentChunks(message)) {
      if (chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER) {
        count += 1;
      }
    }
  }
  return count;
}

test("default export registers the handler for before_provider_request", () => {
  const registrations: Array<{ event: string; handler: unknown }> = [];
  const pi = {
    on(event: string, handler: unknown): () => void {
      registrations.push({ event, handler });
      return () => {};
    },
  } as unknown as ExtensionAPI;

  registerPiExtension(pi);

  assert.equal(registrations.length, 1);
  assert.equal(registrations[0]?.event, "before_provider_request");
  assert.strictEqual(registrations[0]?.handler, handleBeforeProviderRequest);
});

test("ignores nonmatching models without validating payloads", () => {
  const malformed = { model: 7, messages: "not-an-array" };
  const nonmatchingModels: unknown[] = [
    undefined,
    null,
    { ...MATCHING_MODEL, provider: "anthropic" },
    { ...MATCHING_MODEL, api: "openai-completions" },
    { ...MATCHING_MODEL, id: "mistral-5-large" },
    { ...MATCHING_MODEL, id: "mistral-5-0-nano" },
    { provider: "mistral", id: "mistral-5-flash" },
    "mistral-5-flash",
  ];
  for (const model of nonmatchingModels) {
    assert.strictEqual(runHandler(malformed, model), undefined);
  }
  assert.strictEqual(runHandler(imagePayload(101), undefined), undefined);
});

test("ignores a string payload.model different from ctx.model.id", () => {
  const mismatched = imagePayload(101, "mistral-5-large");
  assert.strictEqual(runHandler(mismatched, MATCHING_MODEL), undefined);
  assert.equal(countImages(mismatched), 101);
  assert.strictEqual(
    runHandler(
      { model: "other-model", messages: "not-an-array" },
      MATCHING_MODEL,
    ),
    undefined,
  );
});

test("ignores a ctx.model mismatch even when payload.model matches", () => {
  const model = { ...MATCHING_MODEL, id: "mistral-5-large" };
  const payload = imagePayload(101, "mistral-5-large");
  assert.strictEqual(runHandler(payload, model), undefined);
  assert.equal(countImages(payload), 101);
});

test("throws the validator TypeError for malformed matching payloads", () => {
  const cases: Array<{ name: string; payload: unknown; path: string }> = [
    { name: "null payload", payload: null, path: "payload" },
    {
      name: "missing payload.model",
      payload: { messages: [] },
      path: "payload.model",
    },
    {
      name: "nonstring payload.model",
      payload: { model: 7, messages: [] },
      path: "payload.model",
    },
    {
      name: "non-array messages",
      payload: { model: "mistral-5-flash", messages: {} },
      path: "payload.messages",
    },
    {
      name: "malformed image chunk",
      payload: {
        model: "mistral-5-flash",
        messages: [{ role: "user", content: [{ type: "image_url" }] }],
      },
      path: "payload.messages[0].content[0].imageUrl",
    },
  ];
  for (const { name, path, payload } of cases) {
    assert.throws(
      () => runHandler(payload, MATCHING_MODEL),
      (error: unknown) => {
        if (!(error instanceof TypeError)) {
          assert.fail(
            `Expected TypeError for ${name}, received ${String(error)}`,
          );
        }
        assert.ok(
          error.message.includes(path),
          `Expected "${error.message}" to contain "${path}"`,
        );
        return true;
      },
      name,
    );
  }
});

test("passes malformed payloads through when scoping does not match", () => {
  assert.strictEqual(
    runHandler(
      { model: 7, messages: "not-an-array" },
      { ...MATCHING_MODEL, provider: "other" },
    ),
    undefined,
  );
  assert.strictEqual(
    runHandler(
      { model: "other-model", messages: "not-an-array" },
      MATCHING_MODEL,
    ),
    undefined,
  );
});

test("returns the identical payload at 100 images", () => {
  const payload = imagePayload(100);
  const result = runHandler(payload, MATCHING_MODEL);
  assert.strictEqual(result, payload);
});

test("transforms the payload at 101 images without mutating it", () => {
  const payload = imagePayload(101);
  const result = runHandler(payload, MATCHING_MODEL);
  assert.notStrictEqual(result, payload);
  const transformed = result as Payload;
  assert.equal(countImages(transformed), 76);
  assert.equal(countPlaceholders(transformed), 25);
  assert.equal(countImages(payload), 101);
  assert.equal(countPlaceholders(payload), 0);
});

test("transforms nano payloads and preserves the standalone model guard", () => {
  const model = { ...MATCHING_MODEL, id: "mistral-5-nano" };
  const payload = imagePayload(101, model.id);
  const result = runHandler(payload, model);
  assert.notStrictEqual(result, payload);
  const transformed = result as Payload;
  assert.equal(countImages(transformed), 76);
  assert.equal(countPlaceholders(transformed), 25);
  assert.equal(countImages(payload), 101);
  assert.equal(countPlaceholders(payload), 0);
  assert.strictEqual(
    runHandler(imagePayload(101, "mistral-5-flash"), model),
    undefined,
  );
});

test("ExtensionRunner reports a malformed payload and sends it unchanged", async () => {
  const payload = { model: MATCHING_MODEL.id, messages: {} };
  const snapshot = structuredClone(payload);
  const laterPayloads: unknown[] = [];
  const errors: ExtensionError[] = [];
  const runner = runnerWith(
    [
      extensionWith("mistral-image-limit", handleBeforeProviderRequest),
      extensionWith("later", (event) => {
        laterPayloads.push(event.payload);
        return undefined;
      }),
    ],
    MATCHING_MODEL,
  );
  runner.onError((error) => {
    errors.push(error);
  });

  const result = await runner.emitBeforeProviderRequest(payload);

  assert.strictEqual(result, payload);
  assert.deepEqual(payload, snapshot);
  assert.equal(laterPayloads.length, 1);
  assert.strictEqual(laterPayloads[0], payload);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.extensionPath, "mistral-image-limit");
  assert.equal(errors[0]?.event, "before_provider_request");
  assert.equal(errors[0]?.error, "payload.messages must be an array");
});
