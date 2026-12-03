---
name: app-build-publish
description: Build and verify native iOS and Android apps from an Expo TypeScript starter, stage Cloudflare Access sign-in, or prepare signed artifacts for internal or approved public distribution.
---

# Build and publish native apps

Use the consumer app's existing project when it has one. For a new app, copy [the Expo starter](assets/expo-starter/) into the consumer repository and follow its [setup instructions](assets/expo-starter/README.md). Keep product identity, staging configuration and signing in the consumer or its private configuration. Share API contracts, pure rules and state with desktop where useful. Keep device navigation, credential storage and packaging platform-specific.

- For Managed OAuth, protected API integration and the APNs routing stub, read [Staging sign-in and push](references/staging.md).
- For simulator evidence, signed packages, TestFlight or store distribution, read [Build, verify and distribute](references/delivery.md). Use the first-consumer checklist there to record what ran and on which artifact and device.

Fleet owns shared CI hosting, enrollment, subscriptions and signing setup. Native simulator builds, internal uploads and public release are distinct steps. External distribution requires recorded owner approval for the exact artifact and destination, with protected release credentials. A request to build or verify an app grants only the stated scope.

On Android, the starter's custom URI scheme with exact callback and state checks and S256 is limited to staging and internal testing under Coase decision 3cbc4675:1478. Another app may claim the same scheme. Before any public Play release, require verified Android App Links or an equivalent claimed HTTPS redirect and retain the exact callback and state checks and S256.
