# Shared helpers for the sops env scripts. Source this file; don't run it.

# Prints the plaintext of an encrypted env file to stdout.
#
# A `.env.<env>.enc` suffix does not tell sops the serialization, so detect it:
# - a SOPS binary envelope (JSON with a `data` field) starts with `{`;
# - anything else is a dotenv document with per-key encryption.
# Either way the output is the original dotenv bytes.
sops_decrypt_env() {
  local encrypted=$1
  if [[ "$(LC_ALL=C head -c 1 "$encrypted")" == "{" ]]; then
    sops --decrypt --input-type json --output-type binary "$encrypted"
  else
    sops --decrypt --input-type dotenv --output-type dotenv "$encrypted"
  fi
}
