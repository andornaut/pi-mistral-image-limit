import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Context,
  ImageContent,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/mistral-conversations";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handleBeforeProviderRequest } from "../pi.ts";
import { MISTRAL_IMAGE_PLACEHOLDER } from "../mistral-image-limit.ts";

interface InternalChunk {
  type: string;
  text?: string;
  imageUrl?: string;
  [key: string]: unknown;
}

interface InternalToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
  [key: string]: unknown;
}

interface InternalMessage {
  role: string;
  content?: string | InternalChunk[];
  toolCallId?: string;
  toolCalls?: InternalToolCall[];
  [key: string]: unknown;
}

interface InternalPayload {
  model: string;
  messages: InternalMessage[];
  [key: string]: unknown;
}

interface WireChunk {
  type: string;
  text?: string;
  image_url?: string;
  [key: string]: unknown;
}

interface WireToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
  [key: string]: unknown;
}

interface WireMessage {
  role: string;
  content?: string | WireChunk[];
  tool_call_id?: string;
  tool_calls?: WireToolCall[];
  [key: string]: unknown;
}

interface WirePayload {
  model: string;
  messages: WireMessage[];
  [key: string]: unknown;
}

const TOOL_CALL_ID = "abc123def";
const TOOL_NAME = "lookup";
const TOOL_IMAGE_COUNT = 25;
const USER_IMAGE_COUNT = 76;
const TOTAL_IMAGE_COUNT = TOOL_IMAGE_COUNT + USER_IMAGE_COUNT;
const OMITTED_IMAGE_COUNT = 25;
const REMAINING_IMAGE_COUNT = TOTAL_IMAGE_COUNT - OMITTED_IMAGE_COUNT;

const model: Model<"mistral-conversations"> = {
  id: "mistral-5-flash",
  name: "Mistral 5 Flash",
  api: "mistral-conversations",
  provider: "mistral",
  baseUrl: "https://example.invalid",
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128000,
  maxTokens: 8192,
};

function imageContent(index: number): ImageContent {
  return {
    type: "image",
    data: Buffer.from(`image-${index}`).toString("base64"),
    mimeType: "image/png",
  };
}

function images(start: number, count: number): ImageContent[] {
  return Array.from({ length: count }, (_, offset) =>
    imageContent(start + offset),
  );
}

const context: Context = {
  messages: [
    {
      role: "user",
      content: "Run the lookup tool.",
      timestamp: 1,
    },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: TOOL_CALL_ID,
          name: TOOL_NAME,
          arguments: { query: "weather" },
        },
      ],
      api: "mistral-conversations",
      provider: "mistral",
      model: "mistral-5-flash",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: TOOL_CALL_ID,
      toolName: TOOL_NAME,
      content: images(0, TOOL_IMAGE_COUNT),
      isError: false,
      timestamp: 3,
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Analyze these images." },
        ...images(TOOL_IMAGE_COUNT, USER_IMAGE_COUNT),
      ],
      timestamp: 4,
    },
  ],
};

function internalChunks(message: InternalMessage): InternalChunk[] {
  const content = message.content;
  if (!Array.isArray(content)) {
    assert.fail("Expected array content");
  }
  return content;
}

function wireChunks(message: WireMessage): WireChunk[] {
  const content = message.content;
  if (!Array.isArray(content)) {
    assert.fail("Expected array content");
  }
  return content;
}

function internalMessageAt(
  payload: InternalPayload,
  index: number,
): InternalMessage {
  const message = payload.messages[index];
  assert.ok(message, `Expected internal message at index ${index}`);
  return message;
}

function wireMessageAt(payload: WirePayload, index: number): WireMessage {
  const message = payload.messages[index];
  assert.ok(message, `Expected wire message at index ${index}`);
  return message;
}

function countInternalImages(payload: InternalPayload): number {
  let count = 0;
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) {
      continue;
    }
    count += content.filter((chunk) => chunk.type === "image_url").length;
  }
  return count;
}

function countWireImages(payload: WirePayload): number {
  let count = 0;
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) {
      continue;
    }
    count += content.filter((chunk) => chunk.type === "image_url").length;
  }
  return count;
}

function countWirePlaceholders(payload: WirePayload): number {
  let count = 0;
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) {
      continue;
    }
    count += content.filter(
      (chunk) =>
        chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER,
    ).length;
  }
  return count;
}

const SSE_EVENT =
  '{"choices":[{"delta":{"content":"All done"},"finish_reason":"stop"}]}';
const SSE_BODY = `data: ${SSE_EVENT}\n\ndata: [DONE]\n\n`;

test("exercises the real mistral-conversations serializer", async () => {
  const originalContext = structuredClone(context);
  let seenModel: unknown;
  let internalPayload: InternalPayload | undefined;
  let payloadSnapshot: unknown;
  let handlerResult: unknown;
  let requestedUrl: string | undefined;
  let wirePayload: WirePayload | undefined;

  const eventStream = stream(model, normalizeContext(context), {
    apiKey: "test-api-key",
    onPayload: (payload, payloadModel) => {
      seenModel = payloadModel;
      internalPayload = payload as InternalPayload;
      payloadSnapshot = structuredClone(payload);
      handlerResult = handleBeforeProviderRequest(
        { type: "before_provider_request", payload },
        { model: payloadModel } as unknown as ExtensionContext,
      );
      return handlerResult;
    },
    fetch: async (input, init) => {
      requestedUrl = String(input);
      wirePayload = JSON.parse(String(init?.body)) as WirePayload;
      return new Response(SSE_BODY, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const message = await eventStream.result();

  assert.equal(message.stopReason, "stop", message.errorMessage);
  assert.strictEqual(seenModel, model);
  assert.ok(internalPayload, "onPayload was not called");
  assert.ok(wirePayload, "fetch was not called");
  assert.equal(requestedUrl, "https://example.invalid/v1/chat/completions");

  // Internal payload shape before the handler ran.
  assert.equal(internalPayload.model, "mistral-5-flash");
  assert.equal(internalPayload.messages.length, 4);
  const firstUser = internalMessageAt(internalPayload, 0);
  assert.equal(firstUser.role, "user");
  assert.equal(firstUser.content, "Run the lookup tool.");

  const assistant = internalMessageAt(internalPayload, 1);
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.toolCalls?.length, 1);
  assert.equal(assistant.toolCalls?.[0]?.id, TOOL_CALL_ID);
  assert.equal(assistant.toolCalls?.[0]?.function.name, TOOL_NAME);
  assert.equal(
    assistant.toolCalls?.[0]?.function.arguments,
    JSON.stringify({ query: "weather" }),
  );

  const tool = internalMessageAt(internalPayload, 2);
  assert.equal(tool.role, "tool");
  assert.equal(tool.toolCallId, TOOL_CALL_ID);
  const toolChunks = internalChunks(tool);
  assert.equal(toolChunks[0]?.type, "text");
  assert.equal(toolChunks[0]?.text, "(see attached image)");
  const toolImages = toolChunks.filter((chunk) => chunk.type === "image_url");
  assert.equal(toolImages.length, TOOL_IMAGE_COUNT);
  for (const chunk of toolImages) {
    assert.equal(typeof chunk.imageUrl, "string");
    assert.ok(chunk.imageUrl?.startsWith("data:image/png;base64,"));
    assert.ok(!("image_url" in chunk));
  }

  const lastUser = internalMessageAt(internalPayload, 3);
  assert.equal(lastUser.role, "user");
  const userImages = internalChunks(lastUser).filter(
    (chunk) => chunk.type === "image_url",
  );
  assert.equal(userImages.length, USER_IMAGE_COUNT);
  assert.equal(countInternalImages(internalPayload), TOTAL_IMAGE_COUNT);

  // The standalone handler transformed the payload without mutating it.
  assert.notStrictEqual(handlerResult, undefined);
  assert.notStrictEqual(handlerResult, internalPayload);
  const transformed = handlerResult as InternalPayload;
  assert.equal(countInternalImages(transformed), REMAINING_IMAGE_COUNT);
  const transformedToolChunks = internalChunks(
    internalMessageAt(transformed, 2),
  );
  assert.equal(transformedToolChunks.length, 1 + TOOL_IMAGE_COUNT);
  for (const chunk of transformedToolChunks) {
    assert.deepEqual(chunk, { type: "text", text: MISTRAL_IMAGE_PLACEHOLDER });
  }
  assert.deepEqual(internalPayload, payloadSnapshot);

  // Wire body after the serializer conversion.
  assert.equal(wirePayload.model, "mistral-5-flash");
  assert.deepEqual(
    wirePayload.messages.map((entry) => entry.role),
    ["user", "assistant", "tool", "user"],
  );

  const wireAssistant = wireMessageAt(wirePayload, 1);
  assert.ok(!("toolCalls" in wireAssistant));
  assert.equal(wireAssistant.tool_calls?.length, 1);
  assert.equal(wireAssistant.tool_calls?.[0]?.id, TOOL_CALL_ID);
  assert.equal(wireAssistant.tool_calls?.[0]?.type, "function");
  assert.equal(wireAssistant.tool_calls?.[0]?.function.name, TOOL_NAME);
  assert.equal(
    wireAssistant.tool_calls?.[0]?.function.arguments,
    JSON.stringify({ query: "weather" }),
  );

  const wireTool = wireMessageAt(wirePayload, 2);
  assert.equal(wireTool.tool_call_id, TOOL_CALL_ID);
  assert.ok(!("toolCallId" in wireTool));
  const wireToolChunks = wireChunks(wireTool);
  assert.equal(wireToolChunks.length, 1 + TOOL_IMAGE_COUNT);
  for (const chunk of wireToolChunks) {
    assert.deepEqual(chunk, { type: "text", text: MISTRAL_IMAGE_PLACEHOLDER });
  }

  const wireLastUser = wireMessageAt(wirePayload, 3);
  const wireImages = wireChunks(wireLastUser).filter(
    (chunk) => chunk.type === "image_url",
  );
  assert.equal(wireImages.length, REMAINING_IMAGE_COUNT);
  for (const chunk of wireImages) {
    assert.equal(typeof chunk.image_url, "string");
    assert.ok(chunk.image_url?.startsWith("data:image/png;base64,"));
    assert.ok(!("imageUrl" in chunk));
  }
  assert.equal(countWireImages(wirePayload), REMAINING_IMAGE_COUNT);
  assert.equal(countWirePlaceholders(wirePayload), 1 + TOOL_IMAGE_COUNT);

  // The stream completed and the original context was not mutated.
  assert.equal(message.role, "assistant");
  const textBlocks = message.content.filter(
    (block): block is TextContent => block.type === "text",
  );
  assert.equal(textBlocks.length, 1);
  assert.equal(textBlocks[0]?.text, "All done");
  assert.deepEqual(context, originalContext);
});
