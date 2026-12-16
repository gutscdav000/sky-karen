#!/usr/bin/env bash
set -euo pipefail
# Encrypt and decrypt with a throwaway age key, in both serializations, and run
# a command through sops-exec. Needs sops and age-keygen.

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DECRYPT="$REPO_ROOT/scripts/sops-decrypt.sh"
ENCRYPT="$REPO_ROOT/scripts/sops-encrypt.sh"
EXEC="$REPO_ROOT/scripts/sops-exec.sh"
TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

if ! command -v age-keygen >/dev/null; then
  echo "age-keygen is required for this sops round-trip test" >&2
  exit 1
fi

cd "$TMPDIR"
age-keygen -o age.key >/dev/null 2>&1
export SOPS_AGE_RECIPIENTS=$(age-keygen -y age.key)
export SOPS_AGE_KEY_FILE="$TMPDIR/age.key"

expect_permissions_600() {
  if [[ "$(stat -c '%a' "$1")" != '600' ]]; then
    echo "expected $1 to have permissions 600" >&2
    exit 1
  fi
}

# Dotenv serialization (non-prd environments).
printf 'OPENSKY_CLIENT_ID=dev-id\nOPENSKY_CLIENT_SECRET=dev-secret\n' > .env.dev
cp .env.dev expected-dev.env
"$ENCRYPT" dev >/dev/null
if [[ "$(LC_ALL=C head -c 1 .env.dev.enc)" == '{' ]]; then
  echo "expected env-encrypt dev to write dotenv, not a JSON envelope" >&2
  exit 1
fi
rm .env.dev
"$DECRYPT" dev >/dev/null
diff -u expected-dev.env .env.dev
expect_permissions_600 .env.dev

# Binary envelope (prd): plain `sops --decrypt` with no format flags must work.
printf 'OPENSKY_CLIENT_ID=prd-id\nOPENSKY_CLIENT_SECRET=prd-secret\n' > .env.prd
cp .env.prd expected-prd.env
"$ENCRYPT" prd >/dev/null
if [[ "$(LC_ALL=C head -c 1 .env.prd.enc)" != '{' ]]; then
  echo "expected env-encrypt prd to write a JSON binary envelope" >&2
  exit 1
fi
sops --decrypt .env.prd.enc | diff -u expected-prd.env -
rm .env.prd
"$DECRYPT" prd >/dev/null
diff -u expected-prd.env .env.prd
expect_permissions_600 .env.prd

# sops-exec exposes the variables to the command without writing plaintext.
rm .env.prd
output=$("$EXEC" prd bash -c 'printf "%s:%s" "$OPENSKY_CLIENT_ID" "$OPENSKY_CLIENT_SECRET"')
if [[ "$output" != 'prd-id:prd-secret' ]]; then
  echo "sops-exec did not expose the decrypted variables (got: $output)" >&2
  exit 1
fi
if [[ -e .env.prd ]]; then
  echo "sops-exec wrote a plaintext file" >&2
  exit 1
fi

echo "sops round-trip test passed"
