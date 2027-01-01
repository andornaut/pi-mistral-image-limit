// WORKAROUND: Cap Mistral image payloads until the upstream issue is fixed.
// https://github.com/earendil-works/pi/issues/10162
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
  defineExtension,
  type GenerationHooks,
  GenerationTask,
  hook,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

import {
  isMistralImageLimitModel,
  limitMistralImages,
} from "./mistral-image-limit.ts";
import { piMistralImageLimitPlugin } from "./plugin.ts";

export const beforeProviderRequest: GenerationHooks["beforeProviderRequest"] = (
  request,
) => {
  if (!isMistralImageLimitModel(request.model)) {
    return undefined;
  }
  return { payload: limitMistralImages(request.payload) };
};

export default defineFacet((host) => {
  contribute(host, piMistralImageLimitPlugin.id("worker"), (self) => {
    self.contribute(HarnessPlugins, [
      defineExtension({
        name: piMistralImageLimitPlugin.id("worker"),
        hooks: [hook(GenerationTask, { beforeProviderRequest })],
      }),
    ]);
  });
});
