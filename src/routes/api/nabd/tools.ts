import { createFileRoute } from "@tanstack/react-router";
import { createToolRegistry, getPublicToolCatalog } from "@/lib/nabd/agent/tools.server";

export const Route = createFileRoute("/api/nabd/tools")({
  server: {
    handlers: {
      GET: async () =>
        new Response(
          JSON.stringify({ tools: getPublicToolCatalog(createToolRegistry({ env: process.env })) }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        ),
    },
  },
});
