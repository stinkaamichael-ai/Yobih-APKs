# Large APK upload service

The GitHub Pages admin page uses this Cloudflare Worker to upload large APKs in 16 MiB chunks to a private R2 staging bucket, then streams the completed APK into a GitHub Release. The staging object is removed after GitHub confirms the release asset upload. The GitHub token is sent only with the session-creation and finalization requests; it is not stored by the Worker.

## Deploy

1. Authenticate Wrangler with `npx wrangler login`.
2. From this directory, create the R2 bucket and deploy with `npx wrangler r2 bucket create yobih-apk-staging` and `npx wrangler deploy`.
3. In the Admin page, enter the deployed `https://<worker-name>.<account>.workers.dev` URL in **Cloudflare upload service URL**. That URL is saved in this browser only.
4. Use a GitHub token with access to `stinkaamichael-ai/Yobih-APKs` and repository Contents read/write permission. The token must be entered in the existing token field for each admin session.

No GitHub token or R2 credentials need to be added as Worker secrets. R2 access is provided through the configured bucket binding.

## Storage cleanup

The Worker deletes staged APKs after successful publication. Configure R2 lifecycle rules to delete objects under `uploads/` and `sessions/` after one day, and to abort incomplete multipart uploads after one day. This cleans up interrupted uploads and staging objects left behind after a failed GitHub Release request.

GitHub permits release assets under 2 GiB each. Each uploaded APK receives its own release and tag, and the catalog is updated with GitHub's returned download URL.
