#!/bin/sh
set -eu

REPO="${ZIMO_GITHUB_REPO:-zimondeng/zimo}"
INSTALL_DIR="${ZIMO_INSTALL_DIR:-$HOME/.zimo}"
REQ_VERSION="${ZIMO_VERSION:-}"
GITHUB_TOKEN_VAL="${ZIMO_GITHUB_TOKEN:-${GITHUB_TOKEN:-}}"
NO_MODIFY_PATH="${ZIMO_NO_MODIFY_PATH:-0}"

log() {
  printf '%s\n' "$*"
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Darwin) os_id="darwin" ;;
    Linux) os_id="linux" ;;
    *) fail "Unsupported operating system: $os" ;;
  esac
  case "$arch" in
    x86_64|amd64) arch_id="x64" ;;
    arm64|aarch64) arch_id="arm64" ;;
    *) fail "Unsupported architecture: $arch" ;;
  esac
  printf '%s-%s' "$os_id" "$arch_id"
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    fail "No SHA-256 tool found (need sha256sum, shasum, or openssl)."
  fi
}

extract_json_string() {
  json_file="$1"
  key="$2"
  awk -v k="\"$key\"" '
    {
      idx = index($0, k)
      if (idx > 0) {
        rest = substr($0, idx + length(k))
        if (match(rest, /:[[:space:]]*"[^"]*"/)) {
          val = substr(rest, RSTART, RLENGTH)
          sub(/^:[[:space:]]*"/, "", val)
          sub(/"$/, "", val)
          print val
          exit
        }
      }
    }
  ' "$json_file"
}

extract_asset_field() {
  json_file="$1"
  target="$2"
  field="$3"
  awk -v t="\"$target\"" -v f="\"$field\"" '
    BEGIN { in_target = 0; depth = 0 }
    {
      line = $0
      if (!in_target) {
        pos = index(line, t)
        if (pos > 0) {
          after = substr(line, pos + length(t))
          brace = index(after, "{")
          if (brace > 0) {
            in_target = 1
            rest = substr(after, brace)
            for (i = 1; i <= length(rest); i++) {
              c = substr(rest, i, 1)
              if (c == "{") depth++
              else if (c == "}") depth--
            }
            if (index(rest, f) > 0) {
              sub(".*" f "[[:space:]]*:[[:space:]]*\"", "", rest)
              sub("\".*", "", rest)
              print rest
              exit
            }
            if (depth <= 0) exit
          }
        }
      } else {
        if (index(line, f) > 0) {
          val = line
          sub(".*" f "[[:space:]]*:[[:space:]]*\"", "", val)
          sub("\".*", "", val)
          print val
          exit
        }
        for (i = 1; i <= length(line); i++) {
          c = substr(line, i, 1)
          if (c == "{") depth++
          else if (c == "}") depth--
        }
        if (depth <= 0) exit
      }
    }
  ' "$json_file"
}

curl_fetch() {
  url="$1"
  out="$2"
  accept="${3:-}"
  if [ -n "$GITHUB_TOKEN_VAL" ] && [ -n "$accept" ]; then
    curl -fsSL -H "User-Agent: zimo-installer" -H "Authorization: Bearer $GITHUB_TOKEN_VAL" -H "Accept: $accept" -o "$out" "$url"
  elif [ -n "$GITHUB_TOKEN_VAL" ]; then
    curl -fsSL -H "User-Agent: zimo-installer" -H "Authorization: Bearer $GITHUB_TOKEN_VAL" -o "$out" "$url"
  else
    curl -fsSL -H "User-Agent: zimo-installer" -o "$out" "$url"
  fi
}

extract_api_asset_url() {
  json_file="$1"
  asset_name="$2"
  awk -v n="\"$asset_name\"" '
    {
      if (index($0, "\"url\"") > 0) {
        val = $0
        sub(/.*"url"[[:space:]]*:[[:space:]]*"/, "", val)
        sub(/".*/, "", val)
        last_url = val
      }
      if (index($0, "\"name\"") > 0 && index($0, n) > 0 && last_url != "") {
        print last_url
        exit
      }
    }
  ' "$json_file"
}

command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v tar >/dev/null 2>&1 || fail "tar is required."

TARGET="$(detect_target)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

MANIFEST_FILE="$TMP_DIR/latest.json"
RELEASE_JSON_FILE="$TMP_DIR/release.json"
CLEAN_VERSION="${REQ_VERSION#v}"
CLEAN_VERSION="${CLEAN_VERSION#V}"

if [ -n "${ZIMO_UPDATE_MANIFEST_URL:-}" ]; then
  MANIFEST_URL="$ZIMO_UPDATE_MANIFEST_URL"
  curl_fetch "$MANIFEST_URL" "$MANIFEST_FILE"
elif [ -n "${ZIMO_RELEASE_BASE_URL:-}" ]; then
  BASE="${ZIMO_RELEASE_BASE_URL%/}"
  if [ -n "$CLEAN_VERSION" ]; then
    MANIFEST_URL="$BASE/download/v$CLEAN_VERSION/latest.json"
  else
    MANIFEST_URL="$BASE/latest/download/latest.json"
  fi
  curl_fetch "$MANIFEST_URL" "$MANIFEST_FILE"
elif [ -n "$GITHUB_TOKEN_VAL" ]; then
  if [ -n "$CLEAN_VERSION" ]; then
    API_URL="https://api.github.com/repos/$REPO/releases/tags/v$CLEAN_VERSION"
  else
    API_URL="https://api.github.com/repos/$REPO/releases/latest"
  fi
  curl_fetch "$API_URL" "$RELEASE_JSON_FILE" "application/vnd.github+json"
  MANIFEST_API_URL="$(extract_api_asset_url "$RELEASE_JSON_FILE" "latest.json")"
  [ -n "$MANIFEST_API_URL" ] || fail "Could not locate latest.json in GitHub release."
  curl_fetch "$MANIFEST_API_URL" "$MANIFEST_FILE" "application/octet-stream"
else
  if [ -n "$CLEAN_VERSION" ]; then
    MANIFEST_URL="https://github.com/$REPO/releases/download/v$CLEAN_VERSION/latest.json"
  else
    MANIFEST_URL="https://github.com/$REPO/releases/latest/download/latest.json"
  fi
  curl_fetch "$MANIFEST_URL" "$MANIFEST_FILE"
fi

VERSION="$(extract_json_string "$MANIFEST_FILE" "version")"
FILE_NAME="$(extract_asset_field "$MANIFEST_FILE" "$TARGET" "fileName")"
ASSET_URL="$(extract_asset_field "$MANIFEST_FILE" "$TARGET" "url")"
EXPECTED_SHA="$(extract_asset_field "$MANIFEST_FILE" "$TARGET" "sha256" | tr '[:upper:]' '[:lower:]')"
CHANNEL="$(extract_json_string "$MANIFEST_FILE" "channel")"
[ -n "$CHANNEL" ] || CHANNEL="stable"

[ -n "$VERSION" ] || fail "Failed to parse version from manifest."
[ -n "$FILE_NAME" ] && [ -n "$ASSET_URL" ] && [ -n "$EXPECTED_SHA" ] || fail "No release asset found for target $TARGET in v$VERSION."

ARCHIVE_PATH="$TMP_DIR/$FILE_NAME"
if [ -f "$RELEASE_JSON_FILE" ] && [ -n "$GITHUB_TOKEN_VAL" ]; then
  ASSET_API_URL="$(extract_api_asset_url "$RELEASE_JSON_FILE" "$FILE_NAME")"
  [ -n "$ASSET_API_URL" ] || fail "Could not locate asset API URL for $FILE_NAME."
  log "Downloading zimo v$VERSION ($TARGET)..."
  curl_fetch "$ASSET_API_URL" "$ARCHIVE_PATH" "application/octet-stream"
else
  log "Downloading zimo v$VERSION ($TARGET)..."
  curl_fetch "$ASSET_URL" "$ARCHIVE_PATH"
fi

ACTUAL_SHA="$(compute_sha256 "$ARCHIVE_PATH")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  fail "SHA-256 mismatch for $FILE_NAME (expected $EXPECTED_SHA, got $ACTUAL_SHA)"
fi

EXTRACT_DIR="$TMP_DIR/extract"
mkdir -p "$EXTRACT_DIR"
log "Extracting zimo v$VERSION..."
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

STAGED_ROOT="$EXTRACT_DIR"
if [ ! -d "$STAGED_ROOT/runtime" ] || [ ! -d "$STAGED_ROOT/app" ]; then
  FIRST_DIR="$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$FIRST_DIR" ] && [ -d "$FIRST_DIR/runtime" ] && [ -d "$FIRST_DIR/app" ]; then
    STAGED_ROOT="$FIRST_DIR"
  else
    fail "Extracted archive is missing required runtime/ and app/ directories."
  fi
fi

VERSIONS_DIR="$INSTALL_DIR/versions"
TARGET_DIR="$VERSIONS_DIR/$VERSION"
mkdir -p "$VERSIONS_DIR" "$INSTALL_DIR/bin"

if [ -d "$TARGET_DIR" ]; then
  rm -rf "$TARGET_DIR.bak.$$"
  mv "$TARGET_DIR" "$TARGET_DIR.bak.$$"
fi

if ! mv "$STAGED_ROOT" "$TARGET_DIR"; then
  if [ -d "$TARGET_DIR.bak.$$" ]; then
    mv "$TARGET_DIR.bak.$$" "$TARGET_DIR"
  fi
  fail "Failed to install version directory $TARGET_DIR"
fi

chmod +x "$TARGET_DIR/runtime/node" "$TARGET_DIR/app/dist/bin/zimo.js"

if ! SMOKE_OUT="$(ZIMO_NO_UPDATE_CHECK=1 ZIMO_DISABLE_AUTO_UPDATE=1 "$TARGET_DIR/runtime/node" --no-warnings=ExperimentalWarning "$TARGET_DIR/app/dist/bin/zimo.js" --version 2>&1)"; then
  rm -rf "$TARGET_DIR"
  if [ -d "$TARGET_DIR.bak.$$" ]; then
    mv "$TARGET_DIR.bak.$$" "$TARGET_DIR"
  fi
  fail "Smoke test failed for v$VERSION: $SMOKE_OUT"
fi
rm -rf "$TARGET_DIR.bak.$$"

case "$SMOKE_OUT" in
  *"$VERSION"*) ;;
  *) fail "Smoke test version mismatch: expected $VERSION, got $SMOKE_OUT" ;;
esac

PREV_VERSION=""
if [ -f "$INSTALL_DIR/current-version" ]; then
  PREV_VERSION="$(tr -d '\r\n ' < "$INSTALL_DIR/current-version")"
fi

SHIM_PATH="$INSTALL_DIR/bin/zimo"
cat > "$SHIM_PATH.tmp.$$" <<'EOF'
#!/bin/sh
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ZIMO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
CUR_FILE="$ZIMO_ROOT/current-version"
if [ ! -f "$CUR_FILE" ]; then
  printf 'zimo installation is incomplete: missing %s\n' "$CUR_FILE" >&2
  exit 1
fi
ACTIVE_VER="$(tr -d '\r\n ' < "$CUR_FILE")"
if [ -z "$ACTIVE_VER" ]; then
  printf 'zimo installation is incomplete: empty %s\n' "$CUR_FILE" >&2
  exit 1
fi
NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node"
if [ ! -f "$NODE_BIN" ] && [ -f "$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe" ]; then
  NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe"
fi
ENTRY_JS="$ZIMO_ROOT/versions/$ACTIVE_VER/app/dist/bin/zimo.js"
if [ ! -f "$NODE_BIN" ]; then
  printf 'zimo runtime not found: %s\n' "$NODE_BIN" >&2
  exit 1
fi
if [ ! -f "$ENTRY_JS" ]; then
  printf 'zimo entrypoint not found: %s\n' "$ENTRY_JS" >&2
  exit 1
fi
export ZIMO_INSTALL_DIR="$ZIMO_ROOT"
export ZIMO_MANAGED_VERSION="$ACTIVE_VER"
export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"
exec "$NODE_BIN" --no-warnings=ExperimentalWarning "$ENTRY_JS" "$@"
EOF
chmod +x "$SHIM_PATH.tmp.$$"
mv "$SHIM_PATH.tmp.$$" "$SHIM_PATH"

UPDATED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
if [ -n "$PREV_VERSION" ] && [ "$PREV_VERSION" != "$VERSION" ]; then
  cat > "$INSTALL_DIR/current.json.tmp.$$" <<EOF
{
  "schemaVersion": 1,
  "version": "$VERSION",
  "previousVersion": "$PREV_VERSION",
  "channel": "$CHANNEL",
  "repo": "$REPO",
  "updatedAt": "$UPDATED_AT"
}
EOF
else
  cat > "$INSTALL_DIR/current.json.tmp.$$" <<EOF
{
  "schemaVersion": 1,
  "version": "$VERSION",
  "channel": "$CHANNEL",
  "repo": "$REPO",
  "updatedAt": "$UPDATED_AT"
}
EOF
fi
mv "$INSTALL_DIR/current.json.tmp.$$" "$INSTALL_DIR/current.json"

printf '%s\n' "$VERSION" > "$INSTALL_DIR/current-version.tmp.$$"
mv "$INSTALL_DIR/current-version.tmp.$$" "$INSTALL_DIR/current-version"

if [ "$NO_MODIFY_PATH" != "1" ]; then
  BIN_DIR="$INSTALL_DIR/bin"
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *)
      EXPORT_LINE="export PATH=\"$BIN_DIR:\$PATH\""
      for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
        if [ -f "$rc" ]; then
          if ! grep -F "$BIN_DIR" "$rc" >/dev/null 2>&1; then
            printf '\n# zimo CLI\n%s\n' "$EXPORT_LINE" >> "$rc"
            log "Added $BIN_DIR to PATH in $rc"
          fi
        fi
      done
      if [ ! -f "$HOME/.zshrc" ] && [ ! -f "$HOME/.bashrc" ] && [ ! -f "$HOME/.profile" ]; then
        printf '# zimo CLI\n%s\n' "$EXPORT_LINE" > "$HOME/.profile"
        log "Added $BIN_DIR to PATH in $HOME/.profile"
      fi
      ;;
  esac
fi

log "Installed zimo v$VERSION into $INSTALL_DIR"
log "Run 'zimo --version' (or restart your shell if PATH was updated)."
