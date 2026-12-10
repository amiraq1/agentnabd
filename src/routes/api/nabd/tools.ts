import { createFileRoute } from "@tanstack/react-router";
import { handleToolsGet } from "@/lib/nabd/session-handlers.server";

export const Route = createFileRoute("/api/nabd/tools")({
  server: {
    handlers: {
      GET: async ({ request }) => handleToolsGet(request),
    },
  },
});
