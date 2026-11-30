import { createFileRoute } from "@tanstack/react-router";
import {
  handleSessionDelete,
  handleSessionGet,
  handleSessionPost,
} from "@/lib/nabd/session-handlers.server";

export const Route = createFileRoute("/api/nabd/session")({
  server: {
    handlers: {
      GET: async ({ request }) => handleSessionGet(request),
      POST: async ({ request }) => handleSessionPost(request),
      DELETE: async ({ request }) => handleSessionDelete(request),
    },
  },
});
