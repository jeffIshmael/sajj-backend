const env = process.env;
const production = env.NODE_ENV === "production";

function required(name: string, devValue: string) {
  const value = env[name];
  if (value) return value;
  if (production) throw new Error(`${name} is missing. Set it in the environment.`);
  return devValue;
}

export const config = {
  production,
  port: Number(env.PORT || 4000),
  adminEmail: (env.ADMIN_EMAIL || "admin@example.com").trim().toLowerCase(),
  /** Empty means nobody can sign in to admin. */
  adminPassword: required("ADMIN_PASSWORD", ""),
  appSecret: required("APP_SECRET", "development-only"),
  clientOrigin: required("CLIENT_ORIGIN", "http://localhost:3001").replace(/\/+$/, ""),
  databaseUrl: required("DATABASE_URL", ""),
  dataDir: env.DATA_DIR || "./data",
  supabaseUrl: (env.SUPABASE_URL || "").replace(/\/+$/, ""),
  supabaseKey: env.SUPABASE_SERVICE_KEY || "",
  audioBucket: env.AUDIO_BUCKET || "interview-audio",
  /** Off for "false", "no", "off" or "0", however it's capitalised. */
  keepAudio: !/^(false|no|off|0)$/i.test((env.KEEP_AUDIO ?? "").trim()),
  modalUrl: (env.MODAL_URL || "").replace(/\/+$/, ""),
  modalKey: env.MODAL_KEY || "",
};
