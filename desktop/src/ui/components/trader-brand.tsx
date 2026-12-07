import * as React from "react"
import { cn } from "cn"

import { Badge } from "@/components/ui/badge"

function TraderLogo({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg viewBox="0 0 96 96" fill="none" aria-hidden="true" className={cn("size-[18px] shrink-0", className)} {...props}>
      <rect x="0" y="0" width="96" height="96" rx="22" fill="#0f172a" />
      <path d="M30 22v52M48 16v60M66 30v40" stroke="#94a3b8" strokeWidth="4" strokeLinecap="round" />
      <rect x="22" y="36" width="16" height="24" rx="3" fill="#2563eb" />
      <rect x="40" y="28" width="16" height="30" rx="3" fill="#f8fafc" />
      <rect x="58" y="40" width="16" height="20" rx="3" fill="#2563eb" />
    </svg>
  )
}

// The sidebar header: logo, name and whether trading runs or is stopped. In the collapsed icon rail
// only the logo shows, as Packdeck's brand does.
function TraderBrand({ stopped, className, ...props }: React.ComponentProps<"div"> & { stopped: boolean | null }) {
  return (
    <div
      data-slot="trader-brand"
      className={cn("flex h-8 min-w-0 items-center gap-2 px-2 text-sidebar-accent-foreground group-data-[collapsible=icon]:px-[7px]", className)}
      {...props}
    >
      <TraderLogo />
      <b className="shrink-0 whitespace-nowrap text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">agent-trader</b>
      {stopped === null ? null : (
        <Badge variant={stopped ? "warning" : "success"} className="ml-auto shrink-0 group-data-[collapsible=icon]:hidden">
          {stopped ? "Stopped" : "Trading"}
        </Badge>
      )}
    </div>
  )
}

export { TraderBrand, TraderLogo }
