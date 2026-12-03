export function siteUrl() {
  const configuredOrigin = process.env.COWORK_SITE_URL?.trim();
  if (configuredOrigin) {
    const url = URL.canParse(configuredOrigin) ? new URL(configuredOrigin) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new Error("COWORK_SITE_URL must be an HTTP or HTTPS origin, such as https://record.example.com.");
    }
    return url;
  }

  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  return new URL(vercelHost ? `https://${vercelHost}` : "http://localhost:3000");
}
