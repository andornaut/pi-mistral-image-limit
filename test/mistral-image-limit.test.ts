import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isMistralImageLimitModel,
  limitMistralImages,
  MISTRAL_IMAGE_LIMIT,
  MISTRAL_IMAGE_OMISSION_BLOCK,
  MISTRAL_IMAGE_PLACEHOLDER,
} from "../mistral-image-limit.ts";

interface Chunk {
  type: string;
  text?: string;
  imageUrl?: string;
  [key: string]: unknown;
}

interface Message {
  role: string;
  content?: string | Chunk[];
  toolCallId?: string;
  [key: string]: unknown;
}

interface Payload {
  model: string;
  messages: Message[];
  [key: string]: unknown;
}

function textChunk(text: string, fields: Record<string, unknown> = {}): Chunk {
  return { ...fields, type: "text", text };
}

function imageChunk(
  index: number,
  fields: Record<string, unknown> = {},
): Chunk {
  return { ...fields, type: "image_url", imageUrl: `image-${index}` };
}

function imageChunks(count: number, offset = 0): Chunk[] {
  return Array.from({ length: count }, (_, index) =>
    imageChunk(index + offset),
  );
}

function sparseArray(): unknown[] {
  const values: unknown[] = [];
  values.length = 1;
  return values;
}

function makePayload(
  messages: Message[],
  fields: Record<string, unknown> = {},
): Payload {
  return { ...fields, model: "mistral-5-flash", messages };
}

function imagePayload(count: number): Payload {
  return makePayload([{ role: "user", content: imageChunks(count) }]);
}

function contentChunks(message: Message): Chunk[] {
  const content = message.content;
  if (!Array.isArray(content)) {
    throw new Error("Expected array content");
  }
  return content;
}

function messageAt(payload: Payload, index: number): Message {
  const message = payload.messages[index];
  assert.ok(message, `Expected message at index ${index}`);
  return message;
}

function singleMessageChunks(payload: Payload): Chunk[] {
  assert.equal(payload.messages.length, 1);
  return contentChunks(messageAt(payload, 0));
}

function countMessageImages(message: Message): number {
  const content = message.content;
  if (!Array.isArray(content)) {
    return 0;
  }
  const chunks: Chunk[] = content;
  return chunks.filter((chunk) => chunk.type === "image_url").length;
}

function countImages(payload: Payload): number {
  return payload.messages.reduce(
    (count, message) => count + countMessageImages(message),
    0,
  );
}

function countPlaceholders(payload: Payload): number {
  let count = 0;
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) {
      continue;
    }
    const chunks: Chunk[] = content;
    count += chunks.filter(
      (chunk) =>
        chunk.type === "text" && chunk.text === MISTRAL_IMAGE_PLACEHOLDER,
    ).length;
  }
  return count;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return;
  }
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  Object.freeze(value);
}

test("exports the required constants", () => {
  assert.equal(MISTRAL_IMAGE_LIMIT, 100);
  assert.equal(MISTRAL_IMAGE_OMISSION_BLOCK, 25);
  assert.equal(MISTRAL_IMAGE_PLACEHOLDER, "[image omitted]");
});

const boundaryCases = [
  { imageCount: 0, omissionCount: 0 },
  { imageCount: 100, omissionCount: 0 },
  { imageCount: 101, omissionCount: 25 },
  { imageCount: 125, omissionCount: 25 },
  { imageCount: 126, omissionCount: 50 },
  { imageCount: 179, omissionCount: 100 },
  { imageCount: 200, omissionCount: 100 },
];

for (const { imageCount, omissionCount } of boundaryCases) {
  test(`handles ${imageCount} images with ${omissionCount} omissions`, () => {
    const payload = imagePayload(imageCount);
    const originalChunks = [...singleMessageChunks(payload)];
    const result = limitMistralImages(payload);

    if (omissionCount === 0) {
      assert.strictEqual(result, payload);
    } else {
      assert.notStrictEqual(result, payload);
    }
    assert.equal(countImages(result), imageCount - omissionCount);
    assert.equal(countPlaceholders(result), omissionCount);

    const resultChunks = singleMessageChunks(result);
    assert.equal(resultChunks.length, imageCount);
    for (let index = 0; index < imageCount; index += 1) {
      if (index < omissionCount) {
        assert.deepEqual(resultChunks[index], {
          type: "text",
          text: MISTRAL_IMAGE_PLACEHOLDER,
        });
      } else {
        assert.strictEqual(resultChunks[index], originalChunks[index]);
      }
    }
    assert.strictEqual(limitMistralImages(result), result);
  });
}

test("matches only the exact Mistral provider, API, and supported model IDs", () => {
  const matching = {
    provider: "mistral",
    api: "mistral-conversations",
    id: "mistral-5-flash",
  };
  assert.equal(isMistralImageLimitModel(matching), true);
  assert.equal(
    isMistralImageLimitModel({ ...matching, id: "mistral-5-nano" }),
    true,
  );
  assert.equal(
    isMistralImageLimitModel({ ...matching, name: "Mistral Flash" }),
    true,
  );

  const mismatches: unknown[] = [
    { ...matching, provider: "other" },
    { ...matching, api: "other" },
    { ...matching, id: "other" },
    { ...matching, id: "mistral-5-0-nano" },
    { provider: "mistral", id: "mistral-5-flash" },
    null,
    [],
    "mistral-5-flash",
  ];
  for (const model of mismatches) {
    assert.equal(isMistralImageLimitModel(model), false);
  }
});

const malformedCases: Array<{
  name: string;
  payload: unknown;
  path: string;
}> = [
  { name: "a null payload", payload: null, path: "payload" },
  { name: "an array payload", payload: [], path: "payload" },
  {
    name: "a non-string model",
    payload: { model: 7, messages: [] },
    path: "payload.model",
  },
  {
    name: "non-array messages",
    payload: { model: "mistral-5-flash", messages: {} },
    path: "payload.messages",
  },
  {
    name: "a non-record message",
    payload: { model: "mistral-5-flash", messages: [null] },
    path: "payload.messages[0]",
  },
  {
    name: "a sparse messages array",
    payload: { model: "mistral-5-flash", messages: sparseArray() },
    path: "payload.messages[0]",
  },
  {
    name: "an unknown role",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "developer", content: "text" }],
    },
    path: "payload.messages[0].role",
  },
  {
    name: "missing system content",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "system" }],
    },
    path: "payload.messages[0].content",
  },
  {
    name: "non-string user content",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: 7 }],
    },
    path: "payload.messages[0].content",
  },
  {
    name: "string assistant content",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "assistant", content: "text" }],
    },
    path: "payload.messages[0].content",
  },
  {
    name: "string tool content",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "tool", toolCallId: "call", content: "text" }],
    },
    path: "payload.messages[0].content",
  },
  {
    name: "a non-string tool call ID",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "tool", toolCallId: 7, content: [] }],
    },
    path: "payload.messages[0].toolCallId",
  },
  {
    name: "a non-record content chunk",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: [null] }],
    },
    path: "payload.messages[0].content[0]",
  },
  {
    name: "a sparse content array",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: sparseArray() }],
    },
    path: "payload.messages[0].content[0]",
  },
  {
    name: "an unknown chunk type",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: [{ type: "video" }] }],
    },
    path: "payload.messages[0].content[0].type",
  },
  {
    name: "a missing chunk type",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: [{}] }],
    },
    path: "payload.messages[0].content[0].type",
  },
  {
    name: "non-string text",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: 7 }] }],
    },
    path: "payload.messages[0].content[0].text",
  },
  {
    name: "a missing image URL",
    payload: {
      model: "mistral-5-flash",
      messages: [{ role: "user", content: [{ type: "image_url" }] }],
    },
    path: "payload.messages[0].content[0].imageUrl",
  },
];

for (const { name, path, payload } of malformedCases) {
  test(`rejects ${name} with a descriptive payload path`, () => {
    assert.throws(
      () => limitMistralImages(payload),
      (error: unknown) => {
        if (!(error instanceof TypeError)) {
          assert.fail(`Expected TypeError, received ${String(error)}`);
        }
        assert.ok(
          error.message.includes(path),
          `Expected "${error.message}" to contain "${path}"`,
        );
        return true;
      },
    );
  });
}

test("does not mutate input at any depth", () => {
  const nested = { flags: ["original", { deep: true }] };
  const payload = makePayload(
    [
      {
        role: "user",
        content: [
          textChunk("keep", { nested }),
          ...imageChunks(101).map((chunk, index) => ({
            ...chunk,
            details: { index },
          })),
        ],
        nested,
      },
    ],
    { metadata: { request: { id: "request-1" } } },
  );
  const snapshot = structuredClone(payload);
  deepFreeze(payload);

  const result = limitMistralImages(payload);

  assert.deepEqual(payload, snapshot);
  assert.notStrictEqual(result, payload);
});

test("preserves unrelated values and unchanged object identities", () => {
  const metadata = { request: { id: "request-1" } };
  const nested = { flags: ["keep"] };
  const text = textChunk("keep", { providerOptions: { cache: true } });
  const thinking: Chunk = {
    type: "thinking",
    thinking: "reasoning",
    signature: "signature",
  };
  const images = imageChunks(101).map((chunk, index) =>
    index === 100 ? { ...chunk, note: { keep: true } } : chunk,
  );
  const system: Message = {
    role: "system",
    content: "system text",
    systemMetadata: { keep: true },
  };
  const user: Message = {
    role: "user",
    content: [text, thinking, ...images],
    messageId: "user-1",
    nested,
  };
  const assistant: Message = {
    role: "assistant",
    toolCalls: [{ id: "call-1", name: "lookup" }],
  };
  const tool: Message = {
    role: "tool",
    toolCallId: "call-1",
    content: [textChunk("done")],
    toolMetadata: { keep: true },
  };
  const payload = makePayload([system, user, assistant, tool], { metadata });

  const result = limitMistralImages(payload);

  assert.notStrictEqual(result, payload);
  assert.equal(result.messages.length, payload.messages.length);
  assert.deepEqual(
    result.messages.map((message) => message.role),
    ["system", "user", "assistant", "tool"],
  );
  assert.strictEqual(result.metadata, metadata);
  assert.strictEqual(messageAt(result, 0), system);
  assert.strictEqual(messageAt(result, 2), assistant);
  assert.strictEqual(messageAt(result, 3), tool);

  const resultUser = messageAt(result, 1);
  assert.notStrictEqual(resultUser, user);
  assert.equal(resultUser.messageId, "user-1");
  assert.strictEqual(resultUser.nested, nested);
  const resultContent = contentChunks(resultUser);
  assert.strictEqual(resultContent[0], text);
  assert.strictEqual(resultContent[1], thinking);
  assert.deepEqual(resultContent[1], {
    type: "thinking",
    thinking: "reasoning",
    signature: "signature",
  });
  assert.deepEqual(resultContent[2], {
    type: "text",
    text: MISTRAL_IMAGE_PLACEHOLDER,
  });
  assert.strictEqual(resultContent[27], images[25]);
  assert.strictEqual(resultContent[resultContent.length - 1], images[100]);
});

test("counts mixed user and tool images in order and preserves partial tool text", () => {
  const userText = textChunk("user text");
  const userImages = imageChunks(10);
  const toolText = textChunk("(see attached image)");
  const toolImages = imageChunks(91, 10);
  const payload = makePayload([
    { role: "user", content: [userText, ...userImages] },
    {
      role: "tool",
      toolCallId: "call-1",
      content: [toolText, ...toolImages],
    },
  ]);

  const result = limitMistralImages(payload);

  assert.equal(countImages(result), 76);
  assert.equal(countPlaceholders(result), 25);
  const resultUser = messageAt(result, 0);
  assert.equal(countMessageImages(resultUser), 0);
  assert.strictEqual(contentChunks(resultUser)[0], userText);
  const resultTool = messageAt(result, 1);
  assert.equal(countMessageImages(resultTool), 76);
  const resultToolChunks = contentChunks(resultTool);
  assert.strictEqual(resultToolChunks[0], toolText);
  assert.strictEqual(resultToolChunks[16], toolImages[15]);
  assert.equal(toolText.text, "(see attached image)");
});

const toolTextCases = [
  {
    original: "(see attached image)",
    expected: MISTRAL_IMAGE_PLACEHOLDER,
  },
  {
    original: "[tool error] (see attached image)",
    expected: `[tool error] ${MISTRAL_IMAGE_PLACEHOLDER}`,
  },
];

for (const { expected, original } of toolTextCases) {
  test(`corrects exact tool text "${original}" when all its images are omitted`, () => {
    const providerOptions = { cache: false };
    const toolText = textChunk(original, { providerOptions });
    const payload = makePayload([
      {
        role: "tool",
        toolCallId: "call-1",
        content: [toolText, ...imageChunks(25)],
      },
      { role: "user", content: imageChunks(76, 25) },
    ]);

    const result = limitMistralImages(payload);

    const resultTool = messageAt(result, 0);
    assert.equal(countMessageImages(resultTool), 0);
    const resultText = contentChunks(resultTool)[0];
    assert.equal(resultText?.type, "text");
    assert.equal(resultText?.text, expected);
    assert.notStrictEqual(resultText, toolText);
    assert.strictEqual(resultText?.providerOptions, providerOptions);
    assert.equal(countMessageImages(messageAt(result, 1)), 76);
    assert.equal(toolText.text, original);
    assert.strictEqual(limitMistralImages(result), result);
  });
}

const mixedToolTextCases = [
  {
    name: "combined instructional text",
    makeText: () => [textChunk("Review (see attached image)")],
  },
  {
    name: "multiple text chunks",
    makeText: () => [
      textChunk("(see attached image)"),
      textChunk("additional context"),
    ],
  },
];

for (const { makeText, name } of mixedToolTextCases) {
  test(`does not correct ${name} when all tool images are omitted`, () => {
    const originalText = makeText();
    const payload = makePayload([
      {
        role: "tool",
        toolCallId: "call-1",
        content: [...originalText, ...imageChunks(25)],
      },
      { role: "user", content: imageChunks(76, 25) },
    ]);

    const result = limitMistralImages(payload);

    const resultTool = messageAt(result, 0);
    assert.equal(countMessageImages(resultTool), 0);
    const resultChunks = contentChunks(resultTool);
    originalText.forEach((chunk, index) => {
      assert.strictEqual(resultChunks[index], chunk);
    });
  });
}

test("keeps the prefix stable while appending original images from 101 through 125", () => {
  const images = imageChunks(125);
  const previous: Chunk[][] = [];

  for (let count = 101; count <= 125; count += 1) {
    const payload = makePayload([
      { role: "user", content: images.slice(0, count) },
    ]);
    const result = limitMistralImages(payload);
    const current = singleMessageChunks(result);

    assert.equal(current.length, count);
    for (let index = 0; index < 25; index += 1) {
      assert.deepEqual(current[index], {
        type: "text",
        text: MISTRAL_IMAGE_PLACEHOLDER,
      });
    }
    for (let index = 25; index < count; index += 1) {
      assert.strictEqual(current[index], images[index]);
    }

    const prior: Chunk[] | undefined = previous.at(-1);
    if (prior !== undefined) {
      assert.deepEqual(current.slice(0, prior.length), prior);
      for (let index = 25; index < prior.length; index += 1) {
        assert.strictEqual(current[index], prior[index]);
      }
    }
    previous.push(current);
  }
});
