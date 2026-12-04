import { connection } from "next/server";
import type { Metadata } from "next";
import { siteUrl } from "@/lib/site-url";
import "@fontsource/instrument-serif/latin-400.css";
import "@fontsource/instrument-serif/latin-400-italic.css";
import "@fontsource-variable/dm-sans";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: siteUrl(),
  title: { default: "Cowork — Record together", template: "%s · Cowork" },
  description: "A private, browser-based studio to record with friends and edit every track on your device.",
  applicationName: "Cowork",
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  await connection();
  return <html lang="en"><body><div id="operation-progress" role="region" aria-label="Operation progress" />{children}</body></html>;
}
