import type { Metadata } from"next";
import { Google_Sans } from "next/font/google";
import"./globals.css";
import Topbar from"@/components/molecules/Topbar";
import { AuthProvider } from"@/lib/auth-context";
import { ThemeProvider } from"@/components/theme-provider";
import { SnackbarProvider } from"@/components/providers/SnackbarProvider";

const googleSans = Google_Sans({ subsets: ["latin"], variable: "--font-google-sans", adjustFontFallback: false });

export const metadata: Metadata = {
 title:"MeetMaxxing — AI Meeting Copilot",
 description:
"AI-powered meeting intelligence: auto-summaries, action items, semantic memory, and real-time insights powered by Gemini.",
 keywords: ["meeting AI","meeting notes","action items","Gemini AI"],
 openGraph: {
 title:"MeetMaxxing — AI Meeting Copilot",
 description:"AI-powered meeting intelligence powered by Gemini",
 type:"website",
 },
};

export default function RootLayout({
 children,
}: Readonly<{ children: React.ReactNode }>) {
 return (
 <html lang="en"className={`h-full antialiased ${googleSans.variable}`}data-scroll-behavior="smooth"suppressHydrationWarning>
 <head>
 <link rel="preconnect" href="https://meetmaxxing-api.onrender.com" crossOrigin="anonymous" />
 <link rel="dns-prefetch" href="https://meetmaxxing-api.onrender.com" />
 </head>
 <body className="min-h-full flex flex-col bg-bg text-text">
 <ThemeProvider attribute="class"defaultTheme="system"enableSystem disableTransitionOnChange>
 <AuthProvider>
 <SnackbarProvider>
 <a href="#main-content"className="skip-to-content">Skip to content</a>
 <Topbar />
 <main id="main-content"tabIndex={-1}className="flex-1 pb-[calc(5.5rem+env(safe-area-inset-bottom,0px))] md:pb-0 flex flex-col w-full h-full focus:outline-none">
 {children}
 </main>
 </SnackbarProvider>
 </AuthProvider>
 </ThemeProvider>
 </body>
 </html>
 );
}
