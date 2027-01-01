// WORKAROUND: Cap Mistral image payloads until the upstream issue is fixed.
// https://github.com/earendil-works/pi/issues/10162
import type {
  BeforeProviderRequestEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  isMistralImageLimitModel,
  limitMistralImages,
} from "./mistral-image-limit.ts";

export function handleBeforeProviderRequest(
  event: BeforeProviderRequestEvent,
  ctx: ExtensionContext,
): unknown {
  const model = ctx.model;
  if (!model || !isMistralImageLimitModel(model)) {
    return undefined;
  }
  const payloadModel = recordField(event.payload, "model");
  if (typeof payloadModel === "string" && payloadModel !== model.id) {
    return undefined;
  }
  return limitMistralImages(event.payload);
}

export default function (pi: ExtensionAPI): void {
  pi.on("before_provider_request", handleBeforeProviderRequest);
}

function recordField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return (value as Record<string, unknown>)[key];
}
