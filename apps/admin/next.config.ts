import type { NextConfig } from "next";

const config: NextConfig = {
  basePath: process.env.ADMIN_BASE_PATH || undefined,
};

export default config;
