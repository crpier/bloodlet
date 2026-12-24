// Only run remote tests against an explicitly selected, isolated test server.
// Never infer a test target from the publisher's deployment environment.
export function stagingOrigin(value = process.env.BLOODLET_STAGING_ORIGIN) {
  if (value?.startsWith("https://") && URL.canParse(value) && new URL(value).origin === value)
    return value;
  throw Error("Set BLOODLET_STAGING_ORIGIN to an HTTPS origin without a trailing slash");
}
