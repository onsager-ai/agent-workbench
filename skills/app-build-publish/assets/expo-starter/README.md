# Expo native starter

Copy this directory into your consumer repository. Preserve the ignore rules and replace the example name, slug, bundle ID, Android package and reverse-domain scheme in `app.json`. Install with Node 22.20 or newer, following your project's Expo SDK compatibility requirements. Commit the generated lockfile in the consumer repository and use `npm ci` there.

```sh
npm install
```

The sign-in screen opens in a native build with or without staging settings. For a local development build on an equipped machine use `npx expo run:ios` or `npx expo run:android`. For later JavaScript edits use `npm start` with the installed development client. Expo Go cannot run the app's privately registered OAuth callback. For a standalone simulator app or a signed artifact, use the profiles in `eas.json` with the `app-build-publish` skill's `references/delivery.md` guide.

For staging sign-in put the following **public client metadata** in your ignored `.env.local` or the corresponding consumer build environment. Values compiled into the app are readable. Replace the placeholders with the exact values verified using the skill's `references/staging.md` guide.

```dotenv
EXPO_PUBLIC_ACCESS_RESOURCE=
EXPO_PUBLIC_ACCESS_ISSUER=
EXPO_PUBLIC_ACCESS_CLIENT_ID=
EXPO_PUBLIC_ACCESS_REDIRECT_URI=example.nativeapp://oauth/callback
```

Set `EXPO_PUBLIC_ACCESS_ISSUER` to the full HTTPS origin. For a `https://<team>.cloudflareaccess.com` origin, the starter also accepts the exact bare team hostname in the authorization-server metadata's `issuer` field, as shown in Cloudflare's discovery example. Verify the deployed metadata and sign-in on staging.

Rebuild after changing the scheme or embedded configuration. Without all settings the screen shows that sign-in is unavailable. With settings it only reaches the signed-in screen after the protected resource accepts the bearer.
