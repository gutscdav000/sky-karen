# Environment secrets

Production credentials live in `.env.prd.enc`, encrypted with SOPS and age.
`.sops.yaml` contains the public recipient only. The private identity stays outside
the repository at `~/.config/sops/age/keys.txt` (permissions 600). Back up that key
securely: another machine needs the corresponding private key to decrypt this file.

On devbox, `SOPS_AGE_KEY_FILE` is configured in `.bashrc` and `.profile`.
For another shell or machine:

```bash
export SOPS_AGE_KEY_FILE="$HOME/.config/sops/age/keys.txt"
```

Run these commands from the repository root. Explicit dotenv flags are necessary
because the `.enc` suffix does not identify the contents as dotenv.

```bash
# Decrypt to a local file; a restrictive umask protects newly created files.
umask 077
sops --decrypt --input-type dotenv --output-type dotenv \
  --output .env.prd .env.prd.enc

# Encrypt after editing .env.prd. The override selects the creation rule.
sops --encrypt --filename-override .env.prd.enc \
  --input-type dotenv --output-type dotenv \
  --output .env.prd.enc .env.prd
```

Use `.env.example` to see configuration names. `.env`, `.env.prd`, and other
plaintext env variants are ignored. Gitignore can be bypassed with `git add -f`;
CI also checks tracked environment files and requires SOPS ciphertext in `.enc`
files. Neither check is a general purpose secret scanner. Never commit the private
age key or include credentials or access tokens in logs, fixtures, or PR text.
