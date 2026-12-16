#!/usr/bin/env bash
set -euo pipefail
# Decrypt a committed .env.<env>.enc into its git-ignored plaintext .env.<env>.
# Usage: just env-decrypt <env>

source "$(dirname "${BASH_SOURCE[0]}")/lib/sops-env.sh"

ENV=${1:?Usage: just env-decrypt <env>}
TARGET_FILE=".env.$ENV"
TARGET_ENC=".env.$ENV.enc"

if [ ! -f "$TARGET_ENC" ]; then
  echo "Error: $TARGET_ENC not found" >&2
  exit 1
fi

umask 077
TEMP_FILE=$(mktemp "${TARGET_FILE}.tmp.XXXXXX")
trap 'rm -f "$TEMP_FILE"' EXIT

# Replace a known-good plaintext file only after sops has written a complete
# replacement, so a failed decryption never leaves an empty or partial file.
sops_decrypt_env "$TARGET_ENC" > "$TEMP_FILE"
mv -f "$TEMP_FILE" "$TARGET_FILE"
trap - EXIT
echo "Decrypted $TARGET_ENC -> $TARGET_FILE"
