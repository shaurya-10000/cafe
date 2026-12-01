"use client";

import { useEffect, useRef, useState } from "react";
import {
  Loader2,
  Megaphone,
  Save,
  Upload,
} from "lucide-react";
import { toast } from "sonner";

import { setStoreAnnouncement } from "@/app/admin/actions";
import { useSupabaseClient } from "@/utils/supabase/client";

type FontSize = "sm" | "md" | "lg";
type FontStyle = "sans" | "serif" | "mono";

interface BannerFormState {
  enabled: boolean;
  heading: string;
  body: string;
  backgroundImageUrl: string;
  backgroundColor: string;
  textColor: string;
  fontSize: FontSize;
  fontStyle: FontStyle;
  ctaLabel: string;
  ctaHref: string;
}

const DEFAULT_STATE: BannerFormState = {
  enabled: false,
  heading: "Special Offer",
  body: "Enjoy 10% off your morning espresso when you order online.",
  backgroundImageUrl: "",
  backgroundColor: "#18181b",
  textColor: "#ffffff",
  fontSize: "md",
  fontStyle: "sans",
  ctaLabel: "Explore Menu",
  ctaHref: "/#menu",
};

export function AnnouncementTab() {
  const supabase = useSupabaseClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [form, setForm] = useState<BannerFormState>(DEFAULT_STATE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/store-defaults", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { announcement?: Partial<BannerFormState> | null } | null) => {
        if (!cancelled && data?.announcement) {
          setForm((prev) => ({
            ...prev,
            ...data.announcement,
            backgroundImageUrl: data.announcement?.backgroundImageUrl ?? "",
            ctaLabel: data.announcement?.ctaLabel ?? "",
            ctaHref: data.announcement?.ctaHref ?? "",
          }));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleUploadImage = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Please select an image file.");
      return;
    }
    setUploading(true);
    try {
      const ext = file.name.split(".").pop() || "jpg";
      const path = `banners/${crypto.randomUUID()}.${ext}`;
      const { error } = await supabase.storage
        .from("catalog-media")
        .upload(path, file, { cacheControl: "3600", upsert: false });
      if (error) throw error;
      const { data } = supabase.storage.from("catalog-media").getPublicUrl(path);
      setForm((prev) => ({ ...prev, backgroundImageUrl: data.publicUrl }));
      toast.success("Banner background uploaded.");
    } catch {
      toast.error("Failed to upload background image.");
    } finally {
      setUploading(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await setStoreAnnouncement({
        enabled: form.enabled,
        heading: form.heading,
        body: form.body,
        backgroundImageUrl: form.backgroundImageUrl || null,
        backgroundColor: form.backgroundColor,
        textColor: form.textColor,
        fontSize: form.fontSize,
        fontStyle: form.fontStyle,
        ctaLabel: form.ctaLabel,
        ctaHref: form.ctaHref,
      });

      if (!res.ok) {
        toast.error(res.error ?? "Failed to save banner.");
        return;
      }

      toast.success("Storefront announcement banner saved.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 size={28} className="animate-spin text-cafe-accent" aria-hidden="true" />
      </div>
    );
  }

  const fontClass =
    form.fontStyle === "serif"
      ? "font-serif"
      : form.fontStyle === "mono"
        ? "font-mono"
        : "font-sans";
  const headingSize =
    form.fontSize === "lg"
      ? "text-lg md:text-xl"
      : form.fontSize === "sm"
        ? "text-xs"
        : "text-sm md:text-base";
  const bodySize =
    form.fontSize === "lg"
      ? "text-sm md:text-base"
      : form.fontSize === "sm"
        ? "text-[11px]"
        : "text-xs md:text-sm";

  return (
    <div className="mx-auto max-w-5xl space-y-8 pb-24">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-cafe-border pb-6">
        <div>
          <h1 className="flex items-center gap-3 text-3xl font-semibold tracking-tighter text-cafe-fg md:text-4xl">
            <Megaphone size={28} className="text-cafe-accent" aria-hidden="true" />
            Announcement Banner
          </h1>
          <p className="mt-1 text-[10px] font-bold uppercase tracking-widest text-gray-500">
            Customize storefront promo &amp; holiday banners
          </p>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-3 rounded-full border border-cafe-border bg-cafe-card px-4 py-2 text-xs font-black uppercase tracking-wider text-cafe-fg">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm((p) => ({ ...p, enabled: e.target.checked }))}
            className="h-4 w-4 rounded accent-cafe-accent"
          />
          {form.enabled ? "Banner Enabled" : "Banner Hidden"}
        </label>
      </header>

      {/* Live Preview */}
      <section className="space-y-2">
        <p className="text-[10px] font-black uppercase tracking-widest text-gray-500">
          Live Preview
        </p>
        <div
          className={`relative overflow-hidden rounded-2xl border border-cafe-border px-5 py-4 ${fontClass}`}
          style={{
            backgroundColor: form.backgroundColor,
            color: form.textColor,
            backgroundImage: form.backgroundImageUrl
              ? `url("${form.backgroundImageUrl}")`
              : undefined,
            backgroundSize: "cover",
            backgroundPosition: "center",
          }}
        >
          {form.backgroundImageUrl && (
            <div aria-hidden="true" className="absolute inset-0 bg-black/55" />
          )}
          <div className="relative z-10 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <Megaphone size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              <div>
                <p className={`font-black uppercase tracking-wider ${headingSize}`}>
                  {form.heading || "Banner Heading"}
                </p>
                <p className={`font-medium opacity-90 ${bodySize}`}>
                  {form.body || "Banner message body..."}
                </p>
              </div>
            </div>
            {form.ctaLabel && (
              <span className="rounded-full border border-current/30 bg-white/15 px-4 py-1.5 text-[11px] font-black uppercase tracking-widest">
                {form.ctaLabel}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* Form Controls */}
      <div className="grid grid-cols-1 gap-6 rounded-[2rem] border border-cafe-border bg-cafe-card p-6 md:grid-cols-2">
        <div className="space-y-2 md:col-span-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Heading
          </label>
          <input
            type="text"
            maxLength={120}
            value={form.heading}
            onChange={(e) => setForm((p) => ({ ...p, heading: e.target.value }))}
            placeholder="Happy Hour Special"
            className="w-full rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm font-bold text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
          />
        </div>

        <div className="space-y-2 md:col-span-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Body Text
          </label>
          <textarea
            rows={2}
            maxLength={400}
            value={form.body}
            onChange={(e) => setForm((p) => ({ ...p, body: e.target.value }))}
            placeholder="Get 15% off all cold brews every afternoon..."
            className="w-full resize-none rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
          />
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Font Size
          </label>
          <select
            value={form.fontSize}
            onChange={(e) => setForm((p) => ({ ...p, fontSize: e.target.value as FontSize }))}
            className="w-full rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm font-bold text-cafe-fg outline-none"
          >
            <option value="sm">Small (Compact)</option>
            <option value="md">Medium (Default)</option>
            <option value="lg">Large (Hero Promo)</option>
          </select>
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Font Style
          </label>
          <select
            value={form.fontStyle}
            onChange={(e) => setForm((p) => ({ ...p, fontStyle: e.target.value as FontStyle }))}
            className="w-full rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm font-bold text-cafe-fg outline-none"
          >
            <option value="sans">Sans Serif (Modern)</option>
            <option value="serif">Serif (Editorial)</option>
            <option value="mono">Monospace (Technical)</option>
          </select>
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Background Color
          </label>
          <div className="flex items-center gap-3">
            <input
              type="color"
              value={form.backgroundColor}
              onChange={(e) => setForm((p) => ({ ...p, backgroundColor: e.target.value }))}
              className="h-11 w-14 cursor-pointer rounded-xl border border-cafe-border bg-transparent"
            />
            <span className="font-mono text-xs text-gray-500">{form.backgroundColor}</span>
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Text Color
          </label>
          <div className="flex items-center gap-3">
            <input
              type="color"
              value={form.textColor}
              onChange={(e) => setForm((p) => ({ ...p, textColor: e.target.value }))}
              className="h-11 w-14 cursor-pointer rounded-xl border border-cafe-border bg-transparent"
            />
            <span className="font-mono text-xs text-gray-500">{form.textColor}</span>
          </div>
        </div>

        <div className="space-y-2 md:col-span-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Background Image URL (Optional)
          </label>
          <div className="flex flex-wrap gap-3">
            <input
              type="url"
              value={form.backgroundImageUrl}
              onChange={(e) =>
                setForm((p) => ({ ...p, backgroundImageUrl: e.target.value }))
              }
              placeholder="https://... or upload an image"
              className="min-w-[200px] flex-1 rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => void handleUploadImage(e.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-xs font-black uppercase tracking-wider text-cafe-fg hover:bg-cafe-fg/5 disabled:opacity-50"
            >
              {uploading ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Upload size={14} aria-hidden="true" />
              )}
              Upload Image
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Button Label (Optional)
          </label>
          <input
            type="text"
            maxLength={40}
            value={form.ctaLabel}
            onChange={(e) => setForm((p) => ({ ...p, ctaLabel: e.target.value }))}
            placeholder="Explore Menu"
            className="w-full rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
          />
        </div>

        <div className="space-y-2">
          <label className="text-[10px] font-black uppercase tracking-widest text-gray-500">
            Button Link (Optional)
          </label>
          <input
            type="text"
            maxLength={200}
            value={form.ctaHref}
            onChange={(e) => setForm((p) => ({ ...p, ctaHref: e.target.value }))}
            placeholder="/#menu"
            className="w-full rounded-2xl border border-cafe-border bg-cafe-bg px-4 py-3 text-sm text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
          />
        </div>

        <div className="flex justify-end pt-2 md:col-span-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-2 rounded-full bg-cafe-fg px-8 py-3.5 text-xs font-black uppercase tracking-widest text-cafe-bg transition-all hover:opacity-90 disabled:opacity-50"
          >
            {saving ? (
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            ) : (
              <Save size={15} aria-hidden="true" />
            )}
            Save Banner
          </button>
        </div>
      </div>
    </div>
  );
}