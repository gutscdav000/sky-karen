"""Reject tracked plaintext env files and malformed SOPS dotenv files."""
import pathlib
import re
import subprocess


def problem(name, content):
    base = pathlib.PurePosixPath(name).name
    if not (base.startswith('.env') or '.env' in base):
        return None
    if base == '.env.example' or (base.startswith('.env.') and base.endswith('.example')):
        return None
    if not (base.startswith('.env.') and base.endswith('.enc')):
        return 'plaintext environment filename'
    entries = [line for line in content.splitlines() if line.strip() and not line.lstrip().startswith('#')]
    if not any(line.startswith('sops_mac=ENC[') for line in entries):
        return 'missing SOPS integrity metadata'
    for line in entries:
        key, sep, value = line.partition('=')
        if not sep or (not key.startswith('sops_') and not re.fullmatch(r'ENC\[AES256_GCM,.*\]', value)):
            return 'unencrypted value in encrypted environment file'
    return None


if __name__ == '__main__':
    errors = []
    files = subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0')
    for name in filter(None, files):
        base = pathlib.PurePosixPath(name).name
        if base.startswith('.env') or '.env' in base:
            issue = problem(name, pathlib.Path(name).read_text())
            if issue:
                errors.append(f'{name}: {issue}')
    if errors:
        raise SystemExit('\n'.join(errors))
    print('Tracked environment files passed validation.')
