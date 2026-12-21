import type { NextConfig } from "next";
import { execSync } from "child_process";

let gitCommit = process.env.NEXT_PUBLIC_GIT_COMMIT || "dev";
if (gitCommit === "dev") {
  try {
    gitCommit = execSync("git rev-parse --short HEAD").toString().trim();
  } catch {}
}

const nextConfig: NextConfig = {
  // The standalone output is what the packages ship. A file access whose path
  // only exists at run time (DATA_DIR, a system command) carries
  // /*turbopackIgnore: true*/: without it the build cannot tell which files are
  // meant and copies the whole project -- sources, tests, docs -- into it.
  output: "standalone",
  env: {
    NEXT_PUBLIC_GIT_COMMIT: gitCommit,
  },
  serverExternalPackages: ["ssh2"],
  // No "X-Powered-By: Next.js" on every answer, the login page's included:
  // it tells a scanner what to try before anyone has logged in.
  poweredByHeader: false,
};

export default nextConfig;
