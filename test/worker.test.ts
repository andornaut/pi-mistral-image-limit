import assert from "node:assert/strict";
import { it } from "node:test";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
  type Api,
  type Extension,
  type GenerationHooks,
  GenerationTask,
  type HookApi,
  type Model,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

import { MISTRAL_IMAGE_PLACEHOLDER } from "../mistral-image-limit.ts";
import { piMistralImageLimitPlugin } from "../plugin.ts";
import worker from "../worker.ts";

interface Chunk {
  type: string;
  text?: string;
  imageUrl?: string;
}

interface Payload {
  model: string;
  messages: {
    role: "user";
    content: Chunk[];
  }[];
}

const api = {
  models: { getProviders: () => [] },
} as unknown as HookApi;

function setupWorker(): {
  readonly contributions: [unknown, unknown][];
  readonly extensions: readonly Extension[];
} {
  const contributions: [unknown, unknown][] = [];
  const self = {
    contribute: (registry: unknown, value: unknown) => {
      contributions.push([registry, value]);
    },
  } as unknown as Parameters<typeof worker.setup>[1];
  const host = {
    serve: (
      _type: unknown,
      factory: (params: unknown, self: unknown) => unknown,
    ) => {
      factory({}, self);
    },
  } as unknown as Parameters<typeof worker.setup>[0];
  worker.setup(host, self);

  const extensions = contributions.find(
    ([registry]) => registry === HarnessPlugins,
  )?.[1] as readonly Extension[] | undefined;
  assert.ok(extensions);
  return { contributions, extensions };
}

function generationHook(
  extensions: readonly Extension[],
): GenerationHooks["beforeProviderRequest"] {
  const generation = extensions
    .flatMap((extension) => extension.hooks ?? [])
    .find(({ task }) => task === GenerationTask.definition.name);
  assert.ok(generation, "the worker contributes no generation hook");
  return (generation.handlers as Pick<GenerationHooks, "beforeProviderRequest">)
    .beforeProviderRequest;
}

function model(
  provider = "mistral",
  api = "mistral-conversations",
  id = "mistral-5-flash",
): Model<Api> {
  return { provider, api, id } as Model<Api>;
}

function payload(imageCount: number): Payload {
  return {
    model: "mistral-5-flash",
    messages: [
      {
        role: "user",
        content: Array.from({ length: imageCount }, (_, index) => ({
          type: "image_url",
          imageUrl: `data:image/png;base64,${index}`,
        })),
      },
    ],
  };
}

function chunks(body: Payload): Chunk[] {
  return body.messages.flatMap((message) => message.content);
}

function imageCount(body: Payload): number {
  return chunks(body).filter((chunk) => chunk.type === "image_url").length;
}

it("always contributes one HarnessPlugins generation extension", () => {
  const { contributions, extensions } = setupWorker();
  assert.deepEqual(
    contributions.map(([registry]) => registry),
    [HarnessPlugins],
  );
  assert.equal(extensions.length, 1);
  assert.equal(extensions[0]?.name, piMistralImageLimitPlugin.id("worker"));
  assert.equal(typeof generationHook(extensions), "function");
});

it("scopes replacement to the exact provider, API, and model", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const nonmatching = [
    model("other", "mistral-conversations", "mistral-5-flash"),
    model("mistral", "other", "mistral-5-flash"),
    model("mistral", "mistral-conversations", "other"),
    model("mistral", "mistral-conversations", "mistral-5-0-nano"),
  ];

  await Promise.all(
    nonmatching.map(async (requestModel) => {
      const body = payload(101);
      const original = structuredClone(body);
      const result = await beforeProviderRequest(
        { model: requestModel, payload: body },
        api,
        context,
      );
      assert.equal(result, undefined);
      assert.deepEqual(body, original);
    }),
  );
});

it("returns a request-local result and preserves a valid 100-image payload", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const body = payload(100);
  const result = await beforeProviderRequest(
    { model: model(), payload: body },
    api,
    context,
  );

  assert.ok(result);
  assert.deepEqual(Object.keys(result), ["payload"]);
  assert.strictEqual(result.payload, body);
  assert.equal(imageCount(body), 100);
});

it("caps a valid 101-image payload without mutating the request body", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const body = payload(101);
  const original = structuredClone(body);
  const result = await beforeProviderRequest(
    { model: model(), payload: body },
    api,
    context,
  );

  assert.ok(result);
  assert.deepEqual(Object.keys(result), ["payload"]);
  assert.notStrictEqual(result.payload, body);
  const replacement = result.payload as Payload;
  assert.equal(imageCount(replacement), 76);
  assert.equal(
    chunks(replacement).filter(
      (chunk) =>
        chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER,
    ).length,
    25,
  );
  assert.deepEqual(body, original);

  const repeatedSnapshot = structuredClone(replacement);
  const repeated = await beforeProviderRequest(
    { model: model(), payload: replacement },
    api,
    context,
  );
  assert.ok(repeated);
  assert.strictEqual(repeated.payload, replacement);
  assert.deepEqual(replacement, repeatedSnapshot);
});

it("caps nano with the same request-local transformation", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const body = payload(101);
  body.model = "mistral-5-nano";
  const original = structuredClone(body);
  const result = await beforeProviderRequest(
    {
      model: model("mistral", "mistral-conversations", "mistral-5-nano"),
      payload: body,
    },
    api,
    context,
  );

  assert.ok(result);
  assert.deepEqual(Object.keys(result), ["payload"]);
  assert.notStrictEqual(result.payload, body);
  const replacement = result.payload as Payload;
  assert.equal(imageCount(replacement), 76);
  assert.equal(
    chunks(replacement).filter(
      (chunk) =>
        chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER,
    ).length,
    25,
  );
  assert.deepEqual(body, original);
});

it("reports malformed matching payloads with their exact path", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const malformed = {
    model: "mistral-5-flash",
    messages: [{ role: "user", content: [{ type: "image_url" }] }],
  };

  await assert.rejects(
    async () =>
      beforeProviderRequest(
        { model: model(), payload: malformed },
        api,
        context,
      ),
    {
      name: "TypeError",
      message:
        "payload.messages[0].content[0].imageUrl must be a string for image_url chunks",
    },
  );
});

it("passes malformed nonmatching payloads through without validation", async () => {
  const beforeProviderRequest = generationHook(setupWorker().extensions);
  const malformed = { model: "mistral-5-flash", messages: "invalid" };
  const result = await beforeProviderRequest(
    { model: model("other"), payload: malformed },
    api,
    context,
  );

  assert.equal(result, undefined);
  assert.deepEqual(malformed, {
    model: "mistral-5-flash",
    messages: "invalid",
  });
});
