export function enableTestAlerts(platforms = ["CODEX", "CLAUDE", "GROK", "GEMINI"]) {
  process.env.TELEGRAM_PUSH_ENABLED = "true";
  process.env.TELEGRAM_BOT_TOKEN = "0:non-production-test";
  for (const platform of platforms) {
    process.env[`TELEGRAM_CHANNEL_${platform}`] = `@test_${platform.toLowerCase()}`;
    process.env[`TELEGRAM_URL_${platform}`] = `https://t.me/test_${platform.toLowerCase()}`;
  }
}
