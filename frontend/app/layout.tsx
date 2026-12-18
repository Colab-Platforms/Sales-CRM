import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryProvider } from "@/components/providers/query-provider";
import { ConnectivityBanner } from "@/components/connectivity-banner";
import { ThemeProvider } from "@/components/providers/theme-provider";
import "./globals.css";

// Geist is a neutral grotesk that suits the flat stone-and-ink surfaces.
const geist = Geist({
  variable: "--font-sans",
  subsets: ["latin"],
  display: "swap",
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Avance Sales CRM",
  description: "Universal AI Sales, Calling & Conversational Commerce CRM",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      // next-themes sets the theme class on <html> before React hydrates, so the attribute legitimately differs from the server's markup.
      suppressHydrationWarning
      className={`${geist.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <ThemeProvider>
          <QueryProvider>
            <TooltipProvider>{children}</TooltipProvider>
            <Toaster />
            <ConnectivityBanner />
          </QueryProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
