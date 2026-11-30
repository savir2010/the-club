import type { ReactNode } from "react";
import { ShopHeader } from "@/components/shop/ShopHeader";
import { NoraChat } from "@/components/shop/NoraChat";
import { SiteFooter } from "@/components/SiteChrome";

export default function ShopLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="flex min-h-dvh flex-col">
        <ShopHeader />
        <div className="flex-1">{children}</div>
        <SiteFooter />
        {/* room for the bottom bar (Speak to someone, Ask Nora) on phones */}
        <div className="h-[76px] sm:hidden" aria-hidden />
      </div>
      <NoraChat />
    </>
  );
}
