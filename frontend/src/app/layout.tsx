import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { WalletBar } from "@/components/WalletBar";
import { Providers } from "./providers";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Brankas — vault Cardano berbatas",
  description: "Key bocor tidak sama dengan saldo habis: batas per periode, antrean berjeda, guardian.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="id" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full">
        <Providers>
          <WalletBar />
          <main className="mx-auto w-full max-w-5xl px-5 pb-20 pt-8">{children}</main>
        </Providers>
      </body>
    </html>
  );
}
