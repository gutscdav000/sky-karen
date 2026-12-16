#!/usr/bin/env bash
set -euo pipefail
# Encrypt a plaintext .env.<env> into its committable .env.<env>.enc.
# Usage: just env-encrypt <env>
#
# prd is written as a SOPS binary envelope (JSON with a `data` field) so any tool
# running plain `sops --decrypt`, with no format flags, can read it. Other
# environments stay dotenv, which keeps the changed key names visible in diffs.
# The recipient comes from the .sops.yaml rule matching the .enc file name.

ENV=${1:?Usage: just env-encrypt <env>}
TARGET_FILE=".env.$ENV"
TARGET_ENC=".env.$ENV.enc"

if [ ! -f "$TARGET_FILE" ]; then
  echo "Error: $TARGET_FILE not found" >&2
  exit 1
fi

TEMP_FILE=$(mktemp "${TARGET_ENC}.tmp.XXXXXX")
trap 'rm -f "$TEMP_FILE"' EXIT

# Write to a temporary file first so a failed encryption keeps the old .enc.
if [ "$ENV" = "prd" ]; then
  sops --encrypt --filename-override "$TARGET_ENC" \
    --input-type binary --output-type json "$TARGET_FILE" > "$TEMP_FILE"
else
  sops --encrypt --filename-override "$TARGET_ENC" \
    --input-type dotenv --output-type dotenv "$TARGET_FILE" > "$TEMP_FILE"
fi
mv -f "$TEMP_FILE" "$TARGET_ENC"
trap - EXIT
echo "Encrypted $TARGET_FILE -> $TARGET_ENC"
