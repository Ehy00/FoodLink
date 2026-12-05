import type { Metadata, Viewport } from "next";
// Fonts are bundled with the app. Nothing is fetched from Google or any other
// font host, so no third party learns that someone opened FoodLink.
import "@fontsource/poppins/latin-500.css";
import "@fontsource/poppins/latin-600.css";
import "@fontsource/poppins/latin-700.css";
import "@fontsource/dm-sans/latin-400.css";
import "@fontsource/dm-sans/latin-500.css";
import "@fontsource/dm-sans/latin-700.css";
import "./globals.css";
import { I18nProvider } from "@/components/I18nProvider";
import { ThemeProvider } from "@/components/ThemeProvider";
import { getLang } from "@/lib/i18n/server";

export const metadata: Metadata = {
  title: "FoodLink Alabama: find food near you",
  description:
    "Find food pantries and free meals in Huntsville, Madison, Athens, and Decatur. No account required.",
  // Keep the pilot out of search engines while provider checks are still in progress.
  robots: { index: false, follow: false },
  // OpenStreetMap requires web tile requests to include a valid Referer.
  // strict-origin-when-cross-origin sends only this site's origin to the tile
  // host, which satisfies that requirement without leaking page paths.
  referrer: "strict-origin-when-cross-origin",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#1f6b45",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const lang = await getLang();
  return (
    <html lang={lang} dir={lang === "ar" ? "rtl" : "ltr"} className="h-full antialiased">
      <body className="min-h-full">
        <I18nProvider initialLang={lang}>
          <ThemeProvider>{children}</ThemeProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
