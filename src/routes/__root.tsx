import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { AuthProvider } from "@/lib/auth/provider";
import { PreviewHostBridge } from "@/components/preview-host-bridge";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content:
          "width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
      },
      { title: "Nabd Agent" },
      {
        name: "description",
        content: "مساحة عمل عربية للوكيل والمحادثة، مع بث SSE وبوابات موافقة.",
      },
      {
        property: "og:description",
        content: "مساحة عمل عربية للوكيل والمحادثة، مع بث SSE وبوابات موافقة.",
      },
      { property: "og:url", content: "https://agent.amiraq.org/" },
      { name: "twitter:image", content: "https://agent.amiraq.org/og.jpg" },
      { name: "theme-color", content: "#0f766e" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/__grok/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/__grok/icon-180.png" },
    ],
  }),
  component: () => (
    <html lang="ar" dir="rtl" data-theme="auto" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <PreviewHostBridge />
        <AuthProvider>
          <Outlet />
        </AuthProvider>
        <Scripts />
      </body>
    </html>
  ),
});
