# Habitline for Android

The native app and home-screen widget share an app-private Room database. Open **Today** for scheduled habits and daily progress, **Habits** to manage active and archived habits, **Calendar** for daily history, and **Profile** for local identity and appearance. The app migrates prototype habits, completion dates and widget bindings on first use. A failed migration offers recovery and retains the original preferences. See the [Stage C implementation and verification record](STAGE-C.md).

## Building and running

The [Android APK workflow](../.github/workflows/android-apk.yml) builds the checked-out commit on Ubuntu with JDK 17, Gradle 8.7, API 34 and Build Tools 34.0.0. It verifies the Linux wrapper and official JAR checksums before execution. Gradle verifies its distribution SHA-256. Dependency downloads, compilation and emulation run on GitHub. [Gradle checksum reference](https://gradle.org/release-checksums/).

An authorized push of Android or workflow changes to `habitline_checkpointBranch` starts a debug build. Find **Android APK** in the repository's Actions tab and select the run for the intended commit. Once the workflow is present on the default branch, GitHub also allows **Run workflow** with a branch selector. [GitHub manual workflow rules](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).

See the [signing registry](../docs/ANDROID_SIGNING_REGISTRY.md) for key custody and protected release procedures. Local debug APKs are for development. CI keeps debug APKs on its runner and publishes test reports. Select a single signing input to request a protected build after verification. Only approved APKs with matching public evidence qualify for distribution. Verify the signer against the installed application before any update.

### Adding the widget to your home screen

1. Open Habitline and add an active habit.
2. Long-press an empty area of your Android home screen → **Widgets**.
3. Find **Habitline** in the list and drag its habit widget onto your home screen.
4. The configuration screen appears — pick which habit this widget instance
   should track.
5. Tap the circle on the widget to mark today's habit complete; tap again
   to undo.
