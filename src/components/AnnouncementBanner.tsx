"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Megaphone, X } from "lucide-react";

interface BannerConfig {
  enabled: boolean;
  heading: string;
  body: string;
  backgroundImageUrl?: string | null;
  backgroundColor?: string;
  textColor?: string;
  fontSize?: "sm" | "md" | "lg";
  fontStyle?: "sans" | "serif" | "mono";
  ctaLabel?: string;
  ctaHref?: string;
}

const FONT_SIZE_CLASSES = {
  sm: { heading: "text-xs", body: "text-[11px]" },
  md: { heading: "text-sm md:text-base", body: "text-xs md:text-sm" },
  lg: { heading: "text-base md:text-xl", body: "text-xs md:text-base" },
} as const;

const FONT_STYLE_CLASSES = {
  sans: "font-sans",
  serif: "font-serif",
  mono: "font-mono",
} as const;

export function AnnouncementBanner() {
  const [config, setConfig] = useState<BannerConfig | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/store-defaults", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { announcement?: BannerConfig | null } | null) => {
        if (!cancelled && data?.announcement) {
          setConfig(data.announcement);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (
    dismissed ||
    !config ||
    !config.enabled ||
    (!config.heading && !config.body)
  ) {
    return null;
  }

  const size = FONT_SIZE_CLASSES[config.fontSize ?? "md"];
  const fontClass = FONT_STYLE_CLASSES[config.fontStyle ?? "sans"];
  const bgUrl = config.backgroundImageUrl?.trim();

  return (
    <div
      role="region"
      aria-label="Store announcement"
      className={`relative overflow-hidden border-b border-cafe-border px-4 py-3.5 ${fontClass}`}
      style={{
        backgroundColor: config.backgroundColor || "#18181b",
        color: config.textColor || "#ffffff",
        backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }}
    >
      {bgUrl && (
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-black/55 backdrop-blur-[1px]"
        />
      )}

      <div className="relative z-10 mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 pr-8">
        <div className="flex items-start gap-3">
          <Megaphone
            size={18}
            className="mt-0.5 shrink-0 opacity-90"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            {config.heading && (
              <p className={`font-black uppercase tracking-wider ${size.heading}`}>
                {config.heading}
              </p>
            )}
            {config.body && (
              <p className={`font-medium opacity-90 ${size.body}`}>
                {config.body}
              </p>
            )}
          </div>
        </div>

        {config.ctaLabel && config.ctaHref && (
          <Link
            href={config.ctaHref}
            className="shrink-0 rounded-full border border-current/30 bg-white/15 px-4 py-1.5 text-[11px] font-black uppercase tracking-widest backdrop-blur-sm transition-transform hover:scale-105"
          >
            {config.ctaLabel}
          </Link>
        )}
      </div>

      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss announcement"
        className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-lg p-1.5 opacity-75 transition-opacity hover:opacity-100"
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}