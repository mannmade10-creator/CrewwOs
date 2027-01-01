/** @type {import('next').NextConfig} */
const nextConfig = {
  turbopack: {
    root: "../",
  },
  // Promo video rendering (app/api/promo/tick) runs the bundled ffmpeg binary
  // and needs the fonts and overlay in assets/promo at runtime.
  serverExternalPackages: ["ffmpeg-static"],
  outputFileTracingIncludes: {
    "/api/promo/tick": ["./node_modules/ffmpeg-static/ffmpeg", "./assets/promo/**/*"],
  },
};
module.exports = nextConfig;
