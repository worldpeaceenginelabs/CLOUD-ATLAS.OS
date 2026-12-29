#!/bin/bash
# Builds the unsigned APK with the plain SDK tools (no Gradle, no libraries).
# SDK = Android SDK folder. Sign build/CloudAtlasOS-unsigned.apk with apksigner and your own key.
# The public key of the web app archives comes from ../update-key.pub, the relay search from ../update.
set -e
cd "$(dirname "$0")"
T="$SDK/build-tools/35.0.1"; JAR="$SDK/platforms/android-35/android.jar"
rm -rf build; mkdir -p build/gen build/classes build/dex
cp -r res build/res; mkdir build/res/raw; cp ../update-key.pub build/res/raw/update_key
cp -r ../update build/assets
"$T/aapt2" compile --dir build/res -o build/res.zip
"$T/aapt2" link -o build/base.apk -I "$JAR" --manifest AndroidManifest.xml --java build/gen -A build/assets build/res.zip
javac -nowarn --release 11 -classpath "$JAR" -d build/classes $(find src build/gen -name '*.java')
"$T/d8" --release --min-api 29 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q ../base.apk classes.dex)
"$T/zipalign" -f 4 build/base.apk build/CloudAtlasOS-unsigned.apk
