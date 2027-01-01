import assert from "node:assert/strict";
import { it } from "node:test";

import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
  createModels,
  createRegistry,
  defineExtension,
  type EntryRecord,
  type Extension,
  type GenerationHooks,
  GenerationTask,
  Harness,
  hook,
  type HookApi,
  MemoryStorage,
  type Model,
  type Models,
  type Report,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

import { MISTRAL_IMAGE_PLACEHOLDER } from "../mistral-image-limit.ts";
import worker from "../worker.ts";

interface Chunk {
  type: string;
  text?: string;
  [key: string]: unknown;
}

interface ProviderPayload {
  model: string;
  messages: {
    role: string;
    content?: string | Chunk[];
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
}

interface Attempt {
  readonly beforeEntries: readonly EntryRecord[];
  readonly beforePayload: ProviderPayload;
  readonly snapshot: ProviderPayload;
}

function setupWorker(): readonly Extension[] {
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
  return extensions;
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

async function readEntries(
  reader: Pick<HookApi, "entries">,
): Promise<readonly EntryRecord[]> {
  const page = await reader.entries(
    { order: "ascending" },
    1000,
    undefined,
    context,
  );
  assert.equal(page.next, undefined, "the test entry page must be complete");
  return page.items;
}

function chunks(body: ProviderPayload): Chunk[] {
  return body.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content : [],
  );
}

function imageCount(body: ProviderPayload): number {
  return chunks(body).filter((chunk) => chunk.type === "image_url").length;
}

function placeholderCount(body: ProviderPayload): number {
  return chunks(body).filter(
    (chunk) =>
      chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER,
  ).length;
}

function offlineModels(fetch: typeof globalThis.fetch): Models {
  const provider = mistralProvider();
  const template = provider.getModels()[0];
  assert.ok(template, "the installed Mistral catalog must have a template");
  const model: Model<"mistral-conversations"> = {
    ...template,
    id: "mistral-5-flash",
    name: "Mistral 5 Flash",
    api: "mistral-conversations",
    provider: "mistral",
    input: ["text", "image"],
    reasoning: false,
    contextWindow: 1_000_000,
    maxTokens: 4096,
  };
  const base = createModels();
  base.setProvider({
    ...provider,
    getModels: () => [model],
    getAllModels: () => [model],
    stream: provider.stream.bind(provider),
    streamSimple: provider.streamSimple.bind(provider),
  });

  return new Proxy(base, {
    get(target, property) {
      if (property === "streamSimple") {
        const streamSimple: Models["streamSimple"] = (
          requestModel,
          transcript,
          options,
        ) =>
          target.streamSimple(requestModel, transcript, {
            ...options,
            apiKey: "offline-placeholder",
            fetch,
          });
        return streamSimple;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function completedResponse(): Response {
  const event = {
    id: "offline-response",
    choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  const sse = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function openHarness(
  registry: ReturnType<typeof createRegistry>,
  fetch: typeof globalThis.fetch,
  reports: Report[],
): Promise<Harness> {
  return Harness.open(
    new MemoryStorage(),
    {
      models: offlineModels(fetch),
      registry,
      onReport: (report) => {
        reports.push(report);
      },
      settings: {
        stream: { maxRetries: 0, timeoutMs: 1000 },
        retry: {
          enabled: true,
          maxRetries: 1,
          baseDelayMs: 0,
          maxAgentDelayMs: 0,
        },
        compaction: { enabled: false },
      },
    },
    context,
  );
}

async function submitImages(harness: Harness) {
  const root = await harness.root(context, {
    agent: {
      model: { provider: "mistral", modelId: "mistral-5-flash" },
      thinkingLevel: "off",
      tools: [],
    },
  });
  const content = Array.from({ length: 101 }, () => ({
    type: "image" as const,
    data: "AA==",
    mimeType: "image/png",
  }));
  const submission = await root.submit({ type: "input", content }, context);
  return { root, submission };
}

it("caps each real durable retry without changing stored history", async () => {
  const contributed = setupWorker();
  assert.equal(contributed.length, 1);
  const beforeProviderRequest = generationHook(contributed);
  const attempts: Attempt[] = [];
  const pending: Attempt[] = [];
  const wireBodies: ProviderPayload[] = [];
  const reports: Report[] = [];

  const beforeProbe = defineExtension({
    name: "test.mistral-image-limit.before",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: async (request, api) => {
          const beforePayload = request.payload as ProviderPayload;
          const attempt: Attempt = {
            beforeEntries: await readEntries(api),
            beforePayload,
            snapshot: structuredClone(beforePayload),
          };
          assert.equal(imageCount(beforePayload), 101);
          attempts.push(attempt);
          pending.push(attempt);
        },
      }),
    ],
  });
  const afterProbe = defineExtension({
    name: "test.mistral-image-limit.after",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: async (request, api) => {
          const attempt = pending.shift();
          assert.ok(attempt, "each after probe needs a before probe");
          assert.deepEqual(await readEntries(api), attempt.beforeEntries);
          assert.deepEqual(attempt.beforePayload, attempt.snapshot);

          const afterPayload = request.payload as ProviderPayload;
          assert.equal(imageCount(afterPayload), 76);
          assert.equal(placeholderCount(afterPayload), 25);
          const repeatedSnapshot = structuredClone(afterPayload);
          const repeated = await beforeProviderRequest(
            { model: request.model, payload: afterPayload },
            api,
            context,
          );
          assert.ok(repeated);
          assert.strictEqual(repeated.payload, afterPayload);
          assert.deepEqual(afterPayload, repeatedSnapshot);
          assert.deepEqual(await readEntries(api), attempt.beforeEntries);
        },
      }),
    ],
  });

  let fetchCount = 0;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    fetchCount += 1;
    if (typeof init?.body !== "string") {
      throw new TypeError("the Mistral request must have a JSON string body");
    }
    wireBodies.push(JSON.parse(init.body) as ProviderPayload);
    if (fetchCount === 1) {
      return new Response("temporary failure", {
        status: 500,
        statusText: "Internal Server Error",
      });
    }
    return completedResponse();
  };

  const registry = createRegistry();
  registry.install(beforeProbe);
  for (const extension of contributed) {
    registry.install(extension);
  }
  registry.install(afterProbe);
  const harness = await openHarness(registry, fetch, reports);

  try {
    const { root, submission } = await submitImages(harness);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done", JSON.stringify(settled));
    assert.deepEqual(reports, []);

    assert.equal(attempts.length, 2);
    assert.equal(pending.length, 0);
    assert.equal(wireBodies.length, 2);
    for (const body of wireBodies) {
      assert.equal(imageCount(body), 76);
      assert.equal(placeholderCount(body), 25);
    }

    const finalEntries = await readEntries(root);
    const finalById = new Map(
      finalEntries.map((entry) => [entry.id, entry] as const),
    );
    for (const attempt of attempts) {
      for (const entry of attempt.beforeEntries) {
        assert.deepEqual(finalById.get(entry.id), entry);
      }
    }

    const userEntry = finalEntries.find((entry) => entry.kind === "pi.user");
    assert.ok(userEntry);
    const userMessage = userEntry.model?.[0];
    assert.ok(userMessage?.role === "user");
    const storedContent = userMessage.content;
    assert.ok(Array.isArray(storedContent));
    assert.equal(
      storedContent.filter((part) => part.type === "image").length,
      101,
    );
  } finally {
    await harness.close(context);
  }
});

it("sends the original images when validation rejects a document chunk", async () => {
  const contributed = setupWorker();
  const documentUrl = "https://example.invalid/doc";
  const attempts: {
    readonly entries: readonly EntryRecord[];
    readonly images: readonly Chunk[];
    readonly documentPath: string;
    readonly payload: ProviderPayload;
  }[] = [];
  const afterPayloads: unknown[] = [];
  const wireBodies: ProviderPayload[] = [];
  const reports: Report[] = [];

  const beforeProbe = defineExtension({
    name: "test.mistral-image-limit.before",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: async (request, api) => {
          const payload = structuredClone(request.payload) as ProviderPayload;
          const images = structuredClone(chunks(payload));
          const userIndex = payload.messages.findLastIndex(
            (message) => message.role === "user",
          );
          const content = payload.messages[userIndex]?.content;
          assert.ok(Array.isArray(content));
          const documentIndex = content.length;
          content.push({ type: "document_url", documentUrl });
          attempts.push({
            entries: structuredClone(await readEntries(api)),
            images,
            documentPath: `payload.messages[${userIndex}].content[${documentIndex}].type`,
            payload,
          });
          return { payload };
        },
      }),
    ],
  });
  const afterProbe = defineExtension({
    name: "test.mistral-image-limit.after",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: (request) => {
          afterPayloads.push(request.payload);
          return undefined;
        },
      }),
    ],
  });
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    if (typeof init?.body !== "string") {
      throw new TypeError("the Mistral request must have a JSON string body");
    }
    wireBodies.push(JSON.parse(init.body) as ProviderPayload);
    return completedResponse();
  };

  const registry = createRegistry();
  registry.install(beforeProbe);
  for (const extension of contributed) {
    registry.install(extension);
  }
  registry.install(afterProbe);
  const harness = await openHarness(registry, fetch, reports);

  try {
    const { root, submission } = await submitImages(harness);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done", JSON.stringify(settled));

    assert.equal(attempts.length, 1);
    const attempt = attempts[0];
    assert.ok(attempt);
    assert.equal(attempt.images.length, 101);

    assert.equal(reports.length, 1);
    const report = reports[0];
    assert.ok(report?.kind === "extension_error");
    assert.equal(report.extension, contributed[0]?.name);
    assert.ok(report.error instanceof TypeError);
    assert.ok(
      report.error.message.startsWith(`${attempt.documentPath} `),
      report.error.message,
    );

    assert.equal(afterPayloads.length, 1);
    assert.strictEqual(afterPayloads[0], attempt.payload);
    assert.equal(wireBodies.length, 1);
    const body = wireBodies[0];
    assert.ok(body);
    assert.deepEqual(chunks(body), [
      ...attempt.images.map(({ imageUrl, type }) => ({
        type,
        image_url: imageUrl,
      })),
      { type: "document_url", document_url: documentUrl },
    ]);
    assert.equal(imageCount(body), 101);
    assert.equal(placeholderCount(body), 0);

    const finalEntries = await readEntries(root);
    const finalById = new Map(
      finalEntries.map((entry) => [entry.id, entry] as const),
    );
    assert.ok(attempt.entries.some((entry) => entry.kind === "pi.user"));
    for (const entry of attempt.entries) {
      assert.deepEqual(finalById.get(entry.id), entry);
    }
  } finally {
    await harness.close(context);
  }
});
