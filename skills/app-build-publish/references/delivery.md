# Build, verify and distribute

## Build artifacts

In the consumer project, install from its lockfile and run the TypeScript check and Expo Doctor in CI. The maintainer links the Expo project and pins the EAS CLI, build images, Xcode and simulator runtimes. Put the approved staging OAuth metadata in the consumer's build environment. The profiles included here are usable examples with no account bindings or job triggers. Run these commands only in a configured consumer project with an approved build allocation. [Expo build profile reference](https://docs.expo.dev/eas/json/) · [Expo build images](https://docs.expo.dev/build-reference/infrastructure/) · [Expo build environments](https://docs.expo.dev/eas/environment-variables/)

```sh
eas build --platform ios --profile ios-simulator
eas build --platform ios --profile ios-store-build
eas build --platform android --profile android-apk
```

- `ios-simulator` produces an installable simulator archive without device signing. It is separate from the signed iOS archive used for distribution. [Expo iOS simulator builds](https://docs.expo.dev/build-reference/simulators/)
- `ios-store-build` produces an App Store distribution-signed IPA. The release operator provisions the bundle ID, certificate and profile. This step produces a build artifact only. Use the Xcode path below for a build Apple marks internal-only. [Expo app signing](https://docs.expo.dev/app-signing/app-credentials/)
- `android-apk` produces a release APK signed with the consumer's Android keystore. The release operator retains the signing identity for upgrades. Check the certificate on the finished artifact with `apksigner verify --print-certs app.apk` and match its digest against the known signing certificate. Keep the APK in authenticated storage. For EAS internal builds require signed-in access in project settings or restrict artifact access to authorized maintainers. Play takes a separate AAB from `android-store-build`. [Expo APK builds](https://docs.expo.dev/build-reference/apk/) · [Expo internal distribution](https://docs.expo.dev/build/internal-distribution/) · [Android apksigner](https://developer.android.com/tools/apksigner)

Record commit SHA, profile, build ID, app version and build number and digest of each retained artifact. For a public candidate, keep the approved artifact immutable across signing, submission and distribution approval.

## Expo cloud smoke tests in the Device panel

The maintainer first needs an Expo Simulators allocation and an Expo device host exposed to T3. On the authorized consumer project, an exact build ID can attach the artifact to a cloud session. For Android use the APK from the preceding build step. [Expo session setup](https://docs.expo.dev/eas/simulators/how-to/start-a-session/) · [Expo installing by build ID](https://docs.expo.dev/eas/simulators/how-to/install-your-app/) · [Expo device profiles](https://docs.expo.dev/eas/simulators/reference/devices/)

```sh
eas simulator:start --platform ios --type agent-device --build-id "$IOS_BUILD_ID" --non-interactive
eas simulator:start --platform android --type agent-device --build-id "$ANDROID_BUILD_ID" --non-interactive
```

These commands provision Expo sessions with the build as their application source. Use T3 `device_list` to select the available host and device, then `device_open` with both IDs. Use the returned `agent-device` command for app launches, taps, entry, alerts and recordings and T3 `device_screenshot` to inspect the Device panel. If the session isn't exposed there, ask the maintainer to attach the host before attempting the T3 smoke run. Stop the sessions you provisioned by their exact IDs with `eas simulator:stop --id <session-id>` after capturing evidence. Keep session connection details out of source control and logs.

Check compact phone layout, large text, light and dark mode, missing configuration, browser cancellation, valid sign-in and callback, and relaunch with refresh. For a staging test identity, verify expired grants return to sign-in and that API calls are denied after Access policy changes. Record build IDs, OS versions, results and sanitized captures. A simulator demonstrates the flow on its OS image. Physical-phone evidence is needed for production APNs, actual TestFlight install and update, and device-specific Keychain, biometrics or Secure Enclave behavior when used. [Apple simulated and physical devices](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)

## Signed TestFlight internal upload

Use an enrolled consumer app with a unique build number and configured distribution signing. For the internal path, build the consumer source on the approved Mac or in Xcode Cloud. For an Expo project, generate the native iOS project with `npx expo prebuild --platform ios` and make its workspace and shared scheme available to the approved Xcode workflow. If Xcode Cloud needs the workspace at setup, keep the generated native project in that consumer's source and manage subsequent native changes there. Supply the same staging build environment to the archive. [Expo native generation](https://docs.expo.dev/workflow/continuous-native-generation/) · [Apple Xcode Cloud setup](https://developer.apple.com/documentation/xcode/setting-up-your-project-to-use-xcode-cloud)

In Xcode archive a Release build for iOS devices. In Organizer choose **Distribute App → TestFlight Internal Only**. In Xcode Cloud configure the Archive action with **TestFlight (Internal Testing Only)** and use an internal tester group for its TestFlight post-action. In App Store Connect confirm the processed build shows **Internal** under the build number and is available to the intended internal group. Apple enforces the resulting build's scope in App Store Connect. A Developer role with access to the app is sufficient for upload, subject to the maintainer configuring signing and account access. EAS Submit can upload to App Store Connect, but its documented submit profile offers no equivalent internal-only flag. Selecting an internal group after a normal EAS upload is a different scope from the Apple internal-only build designation. [Apple Xcode distribution methods](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases) · [Apple Xcode Cloud actions](https://developer.apple.com/documentation/xcode/configuring-your-xcode-cloud-workflow-s-actions) · [Apple upload roles](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) · [Apple internal testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) · [Expo iOS submit settings](https://docs.expo.dev/eas/json/#ios-specific-options-1)

## Protected release jobs

Use this as an inert job outline in the consumer repository. A maintainer activates jobs with separate signing, internal-upload and public-release credentials. Keep simulator access separate from release credentials.

| Job | Input and effect |
| --- | --- |
| Device smoke | Exact simulator archive or APK and limited Expo device access. Captures simulator evidence. |
| Internal upload | Consumer iOS archive built from the staged commit. Uploads using Apple's internal-only setting and an app-scoped Developer identity. |
| Public submission or external distribution | Immutable artifact verified against recorded owner approval for its digest and exact destination, including store app, track or group. Only this job can access protected release credentials. |

Use the regular iOS store candidate for App Review and an AAB for Play. Public Apple submission requires an App Manager, Admin or Account Holder. Give the Play release identity only the rights to the approved app and track. Require a protected release environment with owner approval recorded against the exact artifact and destination before exposing credentials. A change of artifact or destination requires a new approval. Keep auto-submit off and keep external TestFlight separate from internal distribution. Never embed signing or store credentials in the app or give the internal job access to release credentials. [Apple submission roles](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app/) · [Apple external testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/) · [Expo Android submission](https://docs.expo.dev/submit/android/) · [GitHub deployment environments](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment)

Use the starter's custom URI scheme on Android only for staging and internal testing. The app checks the exact callback and state and uses S256, but another app may claim the same scheme. Before any public Play release, configure and verify Android App Links or an equivalent claimed HTTPS redirect for the release artifact. Keep the exact callback and state checks and S256 with the claimed redirect. [Android App Links](https://developer.android.com/training/app-links)

## First-consumer acceptance

The starter's credential-free CI runs the locked install, TypeScript check, native project generation and Metro export for iOS and Android. Device validation and signed delivery depend on the maintainer provisioning the Expo device host and the consumer's accounts and signing. The maintainer and consumer still need to run these checks against their configured environment.

- [ ] CI checks the committed dependency lockfile and types and produces an iOS simulator archive and APK. Record both exact builds and the iOS and Android Device-panel smoke evidence.
- [ ] Staging Access verifies the discovery contract, exact callback, valid sign-in, cancellation and expired grant. Confirm the expected upstream identity and API permissions on the server.
- [ ] The release operator uploads the signed internal-only build. Confirm its scope in App Store Connect, then install and update from TestFlight on a physical iPhone.
- [ ] The release operator verifies the Android release APK certificate and tests an upgrade using the same signing identity.
- [ ] On a physical iPhone verify the refresh credential lifecycle, production APNs and a tap that opens the authenticated destination. If the product adds biometric signing, verify its enrollment and invalidation on that phone.
