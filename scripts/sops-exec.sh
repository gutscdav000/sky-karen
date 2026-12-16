#!/usr/bin/env bash
set -euo pipefail
# Run a command with .env.<env>.enc decrypted into its environment. The plaintext
# stays in memory and is never written to disk.
# Usage: scripts/sops-exec.sh <env> <command> [args...]

source "$(dirname "${BASH_SOURCE[0]}")/lib/sops-env.sh"

ENV=${1:?Usage: scripts/sops-exec.sh <env> <command> [args...]}
shift
if [ "$#" -eq 0 ]; then
  echo "Usage: scripts/sops-exec.sh <env> <command> [args...]" >&2
  exit 1
fi
TARGET_ENC=".env.$ENV.enc"

if [ ! -f "$TARGET_ENC" ]; then
  echo "Error: $TARGET_ENC not found" >&2
  exit 1
fi

# Decrypt first so a sops failure stops here instead of running without config.
PLAINTEXT=$(sops_decrypt_env "$TARGET_ENC")
set -a
source <(printf '%s\n' "$PLAINTEXT")
set +a
unset PLAINTEXT
exec "$@"
