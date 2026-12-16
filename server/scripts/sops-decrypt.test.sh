#!/usr/bin/env bash
set -euo pipefail
# A failed decryption must keep the existing plaintext and leave no temp file.
# Uses a fake `sops` on PATH; needs no keys.

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPT="$REPO_ROOT/scripts/sops-decrypt.sh"
TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

cd "$TMPDIR"
touch .env.prd.enc
printf 'previous=configuration\n' > .env.prd
mkdir bin

cat > bin/sops <<'SOPS'
#!/usr/bin/env bash
exit 17
SOPS
chmod +x bin/sops

set +e
PATH="$TMPDIR/bin:$PATH" "$SCRIPT" prd >/dev/null 2>&1
status=$?
set -e
if [[ "$status" -ne 17 ]]; then
  echo "expected failed decryption to return 17, got $status" >&2
  exit 1
fi
if [[ "$(<.env.prd)" != 'previous=configuration' ]]; then
  echo "failed decryption replaced the existing plaintext file" >&2
  exit 1
fi
# A glob, not `compgen -G`: the Nix dev shell's bash has no compgen builtin,
# and a missing command would make this check pass silently.
shopt -s nullglob
leftovers=(.env.prd.tmp.*)
shopt -u nullglob
if (( ${#leftovers[@]} > 0 )); then
  echo "failed decryption left a plaintext temporary file" >&2
  exit 1
fi

cat > bin/sops <<'SOPS'
#!/usr/bin/env bash
printf 'new=configuration\n'
SOPS
chmod +x bin/sops
PATH="$TMPDIR/bin:$PATH" "$SCRIPT" prd >/dev/null
if [[ "$(<.env.prd)" != 'new=configuration' ]]; then
  echo "successful decryption did not replace the plaintext file" >&2
  exit 1
fi
if [[ "$(stat -c '%a' .env.prd)" != '600' ]]; then
  echo "expected decrypted plaintext permissions 600" >&2
  exit 1
fi

echo "sops decrypt failure-handling test passed"
