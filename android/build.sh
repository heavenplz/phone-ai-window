#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
SDK_DIR="${ANDROID_SDK_ROOT:-/opt/homebrew/share/android-commandlinetools}"
BUILD_TOOLS="$SDK_DIR/build-tools/35.0.0"
ANDROID_JAR="$SDK_DIR/platforms/android-35/android.jar"
JAVA_HOME="${JAVA_HOME:-/opt/homebrew/Cellar/openjdk/26.0.2.1/libexec/openjdk.jdk/Contents/Home}"
export PATH="$JAVA_HOME/bin:$BUILD_TOOLS:$PATH"

DEFAULT_SERVER_URL="${1:-http://127.0.0.1:4370}"
DEFAULT_TOKEN="${2:-}"
EXPECTED_WAKE_WORD="${3-}"

OUT_DIR="$PROJECT_DIR/build"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/res_compiled" "$OUT_DIR/gen" "$OUT_DIR/classes" "$OUT_DIR/dex"

# Generate BuildConfig.java with server URL, token, and expected wake-word identity
mkdir -p "$OUT_DIR/gen/com/quanquan/phoneaiwindow"
cat > "$OUT_DIR/gen/com/quanquan/phoneaiwindow/BuildConfig.java" <<EOF
package com.quanquan.phoneaiwindow;

public final class BuildConfig {
    public static final String DEFAULT_SERVER_URL = "${DEFAULT_SERVER_URL}";
    public static final String DEFAULT_TOKEN = "${DEFAULT_TOKEN}";
    public static final String EXPECTED_WAKE_WORD = "${EXPECTED_WAKE_WORD}";
}
EOF

echo "==> 1. Compiling Android resources with aapt2"
aapt2 compile --dir "$PROJECT_DIR/res" -o "$OUT_DIR/res_compiled/res.zip"
AAPT_ASSETS_ARGS=()
if [ -d "$PROJECT_DIR/apk_assets" ]; then
  AAPT_ASSETS_ARGS=(-A "$PROJECT_DIR/apk_assets")
fi
aapt2 link \
  -o "$OUT_DIR/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$PROJECT_DIR/AndroidManifest.xml" \
  --java "$OUT_DIR/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 35 \
  "${AAPT_ASSETS_ARGS[@]}" \
  "$OUT_DIR/res_compiled/res.zip"

SHERPA_JAR="$PROJECT_DIR/third_party/sherpa/aar_extracted/classes.jar"
KOTLIN_JAR="$PROJECT_DIR/third_party/sherpa/kotlin-stdlib.jar"
SHERPA_SO="$PROJECT_DIR/third_party/sherpa/aar_extracted/jni/arm64-v8a/libsherpa-onnx-jni.so"
EXTRA_CP=""
D8_JARS=()
if [ -f "$SHERPA_JAR" ] && [ -f "$KOTLIN_JAR" ]; then
  EXTRA_CP=":$SHERPA_JAR:$KOTLIN_JAR"
  D8_JARS=("$SHERPA_JAR" "$KOTLIN_JAR")
fi

echo "==> 2. Compiling Java sources (JDK -> Java 11 bytecode)"
find "$PROJECT_DIR/src" "$OUT_DIR/gen" -name "*.java" > "$OUT_DIR/sources.list"
javac --release 11 \
  -classpath "$ANDROID_JAR$EXTRA_CP" \
  -d "$OUT_DIR/classes" \
  @"$OUT_DIR/sources.list"

echo "==> 3. Converting bytecode to DEX with d8"
CLASS_FILES=()
while IFS= read -r -d '' f; do
  CLASS_FILES+=("$f")
done < <(find "$OUT_DIR/classes" -name "*.class" -print0)

d8 --min-api 26 --lib "$ANDROID_JAR" --output "$OUT_DIR/dex" "${CLASS_FILES[@]}" "${D8_JARS[@]}"

echo "==> 4. Packaging, aligning, and signing APK"
cp "$OUT_DIR/unsigned.apk" "$OUT_DIR/unaligned.apk"
(cd "$OUT_DIR/dex" && zip -q -u "$OUT_DIR/unaligned.apk" classes*.dex)
if [ -f "$SHERPA_SO" ]; then
  mkdir -p "$OUT_DIR/native/lib/arm64-v8a"
  cp "$SHERPA_SO" "$OUT_DIR/native/lib/arm64-v8a/libsherpa-onnx-jni.so"
  (cd "$OUT_DIR/native" && zip -q -u "$OUT_DIR/unaligned.apk" lib/arm64-v8a/libsherpa-onnx-jni.so)
fi
zipalign -p -f 4 "$OUT_DIR/unaligned.apk" "$OUT_DIR/aligned.apk"

KEYSTORE="$PROJECT_DIR/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass android \
    -alias androiddebugkey \
    -keypass android \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=PhoneAIWindow,O=Local,C=CN" >/dev/null 2>&1
fi

apksigner sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --ks-key-alias androiddebugkey \
  --out "$OUT_DIR/PhoneAIWindow.apk" \
  "$OUT_DIR/aligned.apk"

apksigner verify "$OUT_DIR/PhoneAIWindow.apk"
ls -lh "$OUT_DIR/PhoneAIWindow.apk"
echo "✅ Built: $OUT_DIR/PhoneAIWindow.apk (Server: $DEFAULT_SERVER_URL)"
