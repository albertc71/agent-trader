// The desktop panel: sidebar, top bar, notices and the eight screens, built from the design system in src/ui
// as Packdeck's panel is.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import { CommandPalette } from "./command-palette"
import { FlattenDialog, ResumeDialog } from "./controls"
import { PanelProvider, usePanel } from "./panel-state"
import { Screens } from "./screens"
import { Notices, PanelSidebar, TopBar } from "./shell"

// A window near its 760 px minimum keeps the screen and shrinks the sidebar to its icon rail.
const NARROW = "(max-width: 900px)"
function useNarrow() {
  const query = React.useMemo(() => (typeof matchMedia === "function" ? matchMedia(NARROW) : null), [])
  const [narrow, setNarrow] = React.useState(query?.matches ?? false)
  React.useEffect(() => {
    if (!query) return
    const change = () => setNarrow(query.matches)
    query.addEventListener("change", change)
    return () => query.removeEventListener("change", change)
  }, [query])
  return narrow
}

function Panel() {
  const { ui } = usePanel()
  const narrow = useNarrow()
  return (
    <SidebarProvider id="app" open={!narrow} keyboardShortcut={false} aria-busy={ui.busy !== null} className="h-svh min-h-0 overflow-hidden [&_tr]:transition-none [&_button]:transition-none [&_select]:transition-none [&_[data-slot=badge]]:transition-none">
      <PanelSidebar />
      <div className="relative flex h-svh w-full min-w-0 flex-1 flex-col bg-background">
        <TopBar />
        <Notices />
        <main id="content" className="flex min-h-0 flex-1 border-t">
          <Screens />
        </main>
        <FlattenDialog />
        <ResumeDialog />
        <CommandPalette />
      </div>
    </SidebarProvider>
  )
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <PanelProvider>
      <Panel />
    </PanelProvider>
  </TooltipProvider>
)
