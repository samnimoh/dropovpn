// Cloudflare Worker for this folder's static files. Deploy from website/ with `cf deploy .`.
// Assets only: no Worker code runs. `.assetsignore` keeps local and Vercel files out of the upload.
export default {
  worker: {
    name: "dropovpn",
    compatibilityDate: "2026-12-01",
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "none",
    },
  },
};
