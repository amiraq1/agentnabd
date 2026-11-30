import { createFileRoute } from "@tanstack/react-router";
import { handleAgentApprovePost } from "@/lib/nabd/agent/approve-handler.server";

export const Route = createFileRoute("/api/agent/approve")({
  server: {
    handlers: {
      POST: async ({ request }) => handleAgentApprovePost(request),
    },
  },
});
