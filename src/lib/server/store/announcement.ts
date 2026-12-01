import { auth } from "@clerk/nextjs/server";
import { createClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { z } from "zod";

export const announcementSchema = z.object({
  enabled: z.boolean(),
  heading: z.string().trim().max(120),
  body: z.string().trim().max(400),
  backgroundImageUrl: z.string().trim().max(1000).nullable().optional(),
  backgroundColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#18181b"),
  textColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#ffffff"),
  fontSize: z.enum(["sm", "md", "lg"]).default("md"),
  fontStyle: z.enum(["sans", "serif", "mono"]).default("sans"),
  ctaLabel: z.string().trim().max(40).optional(),
  ctaHref: z.string().trim().max(200).optional(),
});

export type AnnouncementConfig = z.infer<typeof announcementSchema>;

export interface SetAnnouncementResult {
  ok: boolean;
  announcement?: AnnouncementConfig;
  error?: string;
}

export async function updateStoreAnnouncementState(
  rawConfig: AnnouncementConfig,
): Promise<SetAnnouncementResult> {
  const { userId } = await auth();
  if (!userId) {
    return { ok: false, error: "Authentication required." };
  }

  const parsed = announcementSchema.safeParse(rawConfig);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid banner configuration.",
    };
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    return { ok: false, error: "Server configuration missing." };
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();

  if (profileError || profile?.role !== "admin") {
    return { ok: false, error: "Admin access required." };
  }

  const cleanConfig: AnnouncementConfig = {
    ...parsed.data,
    backgroundImageUrl: parsed.data.backgroundImageUrl || null,
    ctaLabel: parsed.data.ctaLabel || "",
    ctaHref: parsed.data.ctaHref || "",
  };

  const { error } = await supabaseAdmin
    .from("business_settings")
    .update({ announcement: cleanConfig })
    .eq("id", true);

  if (error) {
    console.error("[store] failed to update announcement", error);
    return { ok: false, error: "Could not save announcement banner." };
  }

  revalidatePath("/");
  revalidatePath("/admin");

  return { ok: true, announcement: cleanConfig };
}