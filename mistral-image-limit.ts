// WORKAROUND: Cap Mistral image payloads until the upstream issue is fixed.
// https://github.com/earendil-works/pi/issues/10162
export const MISTRAL_IMAGE_LIMIT = 100;
export const MISTRAL_IMAGE_OMISSION_BLOCK = 25;
export const MISTRAL_IMAGE_PLACEHOLDER = "[image omitted]";

type UnknownRecord = Record<string, unknown>;
type MessageRole = "system" | "user" | "assistant" | "tool";

interface ValidatedMessage {
  value: UnknownRecord;
  role: MessageRole;
  chunks: UnknownRecord[] | null;
  imageIndexes: number[];
}

interface ValidatedPayload {
  value: UnknownRecord;
  messages: ValidatedMessage[];
  imageCount: number;
}

interface ToolTextCorrection {
  index: number;
  text: string;
}

export function isMistralImageLimitModel(model: unknown): boolean {
  return (
    isRecord(model) &&
    model.provider === "mistral" &&
    model.api === "mistral-conversations" &&
    (model.id === "mistral-5-flash" || model.id === "mistral-5-nano")
  );
}

export function limitMistralImages<T>(payload: T): T {
  const validated = validatePayload(payload);
  if (validated.imageCount <= MISTRAL_IMAGE_LIMIT) {
    return payload;
  }

  const omissionCount =
    Math.ceil(
      (validated.imageCount - MISTRAL_IMAGE_LIMIT) /
        MISTRAL_IMAGE_OMISSION_BLOCK,
    ) * MISTRAL_IMAGE_OMISSION_BLOCK;
  const omittedByMessage = new Map<number, Set<number>>();
  let imageOrdinal = 0;

  for (const [messageIndex, message] of validated.messages.entries()) {
    for (const chunkIndex of message.imageIndexes) {
      if (imageOrdinal < omissionCount) {
        let omitted = omittedByMessage.get(messageIndex);
        if (!omitted) {
          omitted = new Set<number>();
          omittedByMessage.set(messageIndex, omitted);
        }
        omitted.add(chunkIndex);
      }
      imageOrdinal += 1;
    }
  }

  const messages = validated.messages.map((message, messageIndex) => {
    const omitted = omittedByMessage.get(messageIndex);
    const chunks = message.chunks;
    if (!omitted || chunks === null) {
      return message.value;
    }

    const correction = toolTextCorrection(message, omitted);
    const content = chunks.map((chunk, chunkIndex) => {
      if (omitted.has(chunkIndex)) {
        return { type: "text", text: MISTRAL_IMAGE_PLACEHOLDER };
      }
      if (correction?.index === chunkIndex) {
        return { ...chunk, text: correction.text };
      }
      return chunk;
    });
    return { ...message.value, content };
  });

  return { ...validated.value, messages } as unknown as T;
}

function validatePayload(payload: unknown): ValidatedPayload {
  if (!isRecord(payload)) {
    invalid("payload", "must be a record");
  }
  if (typeof payload.model !== "string") {
    invalid("payload.model", "must be a string");
  }

  const messageValues = payload.messages;
  if (!Array.isArray(messageValues)) {
    invalid("payload.messages", "must be an array");
  }
  const values: unknown[] = messageValues;
  const messages = Array.from(values, (message, index) =>
    validateMessage(message, `payload.messages[${index}]`),
  );
  const imageCount = messages.reduce(
    (count, message) => count + message.imageIndexes.length,
    0,
  );
  return { value: payload, messages, imageCount };
}

function validateMessage(value: unknown, path: string): ValidatedMessage {
  if (!isRecord(value)) {
    invalid(path, "must be a record");
  }

  const role = value.role;
  if (!isMessageRole(role)) {
    invalid(
      `${path}.role`,
      'must be one of "system", "user", "assistant", or "tool"',
    );
  }
  if (role === "tool" && typeof value.toolCallId !== "string") {
    invalid(`${path}.toolCallId`, "must be a string for tool messages");
  }

  const content = value.content;
  let chunks: UnknownRecord[] | null = null;
  if (Array.isArray(content)) {
    const contentValues: unknown[] = content;
    chunks = Array.from(contentValues, (chunk, index) =>
      validateChunk(chunk, `${path}.content[${index}]`),
    );
  } else if (role === "system" || role === "user") {
    if (typeof content !== "string") {
      invalid(`${path}.content`, "must be a string or an array");
    }
  } else if (role === "assistant") {
    if (content !== undefined) {
      invalid(`${path}.content`, "must be an array when present");
    }
  } else {
    invalid(`${path}.content`, "must be an array for tool messages");
  }

  const imageIndexes: number[] = [];
  chunks?.forEach((chunk, index) => {
    if (chunk.type === "image_url") {
      imageIndexes.push(index);
    }
  });
  return { value, role, chunks, imageIndexes };
}

function validateChunk(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) {
    invalid(path, "must be a record");
  }

  const type = value.type;
  if (type !== "text" && type !== "image_url" && type !== "thinking") {
    invalid(
      `${path}.type`,
      'must be one of "text", "image_url", or "thinking"',
    );
  }
  if (type === "text" && typeof value.text !== "string") {
    invalid(`${path}.text`, "must be a string for text chunks");
  }
  if (type === "image_url" && typeof value.imageUrl !== "string") {
    invalid(`${path}.imageUrl`, "must be a string for image_url chunks");
  }
  return value;
}

function toolTextCorrection(
  message: ValidatedMessage,
  omitted: ReadonlySet<number>,
): ToolTextCorrection | null {
  const chunks = message.chunks;
  if (
    message.role !== "tool" ||
    chunks === null ||
    message.imageIndexes.length === 0 ||
    omitted.size !== message.imageIndexes.length
  ) {
    return null;
  }

  let textIndex: number | null = null;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (!chunk) {
      return null;
    }
    if (chunk.type === "image_url") {
      continue;
    }
    if (textIndex !== null || chunk.type !== "text") {
      return null;
    }
    textIndex = index;
  }
  if (textIndex === null) {
    return null;
  }

  const textChunk = chunks[textIndex];
  if (!textChunk) {
    return null;
  }
  if (textChunk.text === "(see attached image)") {
    return { index: textIndex, text: MISTRAL_IMAGE_PLACEHOLDER };
  }
  if (textChunk.text === "[tool error] (see attached image)") {
    return {
      index: textIndex,
      text: `[tool error] ${MISTRAL_IMAGE_PLACEHOLDER}`,
    };
  }
  return null;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessageRole(value: unknown): value is MessageRole {
  return (
    value === "system" ||
    value === "user" ||
    value === "assistant" ||
    value === "tool"
  );
}

function invalid(path: string, expectation: string): never {
  throw new TypeError(`${path} ${expectation}`);
}
