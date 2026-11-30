import { createFileRoute } from "@tanstack/react-router";
import { handleChatPost } from "@/lib/nabd/chat-handler.server";

/**
 * POST /api/chat — نقطة النهاية الخادمية المحصّنة لـ Nabd Agent.
 */
export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => handleChatPost(request),
    },
  },
});
