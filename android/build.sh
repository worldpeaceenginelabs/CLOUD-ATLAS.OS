#!/bin/bash
# Builds the signed APK with the plain SDK tools (no Gradle, no libraries).
# SDK = Android SDK folder; CAOS_KEYSTORE and CAOS_KEYSTORE_PASS = release key.
set -e
cd "$(dirname "$0")"
T="$SDK/build-tools/35.0.1"; JAR="$SDK/platforms/android-35/android.jar"
rm -rf build; mkdir -p build/gen build/classes build/dex
"$T/aapt2" compile --dir res -o build/res.zip
"$T/aapt2" link -o build/base.apk -I "$JAR" --manifest AndroidManifest.xml --java build/gen build/res.zip
javac -nowarn --release 11 -classpath "$JAR" -d build/classes $(find src build/gen -name '*.java')
"$T/d8" --release --min-api 29 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q ../base.apk classes.dex)
"$T/zipalign" -f 4 build/base.apk build/aligned.apk
"$T/apksigner" sign --ks "$CAOS_KEYSTORE" --ks-pass env:CAOS_KEYSTORE_PASS --out build/CloudAtlasOS.apk build/aligned.apk
"$T/apksigner" verify build/CloudAtlasOS.apk
