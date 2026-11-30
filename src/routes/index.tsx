import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/nabd/Workspace";

export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  return <Workspace />;
}
