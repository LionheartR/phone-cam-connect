import { supabase } from "@/integrations/supabase/client";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomCode(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

export type CameraSession = {
  id: string;
  code: string;
  status: string;
  expires_at: string;
};

async function withRetry<T>(operation: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(400 * 2 ** attempt, 4000)));
      }
    }
  }
  throw lastError instanceof Error
    ? new Error(
        /fetch/i.test(lastError.message)
          ? "Couldn't reach the pairing service. Check your connection and try again."
          : lastError.message,
      )
    : new Error("Couldn't reach the pairing service.");
}

export async function createCameraSession(): Promise<CameraSession> {
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  return withRetry(async () => {
    const { data, error } = await supabase
      .from("camera_sessions")
      .insert({ code: randomCode(), status: "waiting", expires_at: expiresAt })
      .select("id, code, status, expires_at")
      .single();

    if (error) throw new Error(error.message);
    return data as CameraSession;
  });
}


export async function getCameraSession(id: string): Promise<CameraSession | null> {
  return withRetry(async () => {
    const { data, error } = await supabase
      .from("camera_sessions")
      .select("id, code, status, expires_at")
      .eq("id", id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    return (data as CameraSession | null) ?? null;
  });
}


export async function setSessionStatus(id: string, status: string): Promise<void> {
  await supabase.from("camera_sessions").update({ status }).eq("id", id);
}
