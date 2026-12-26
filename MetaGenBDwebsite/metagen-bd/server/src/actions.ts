import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";

// All generation happens in the browser with the user's own Gemini API key
// (stored only in localStorage). The server stores nothing.
export const Actions = {
  appInfo: defineAction({
    description: "Returns basic app info for MetaGen BD.",
    request: z.object({}),
    response: z.object({ name: z.string(), version: z.string() }),
    async handler() {
      return { name: "MetaGen BD", version: "1.0.0" };
    },
  }),
} satisfies ActionsModule;
