#!/usr/bin/env python3
"""Verify the portable handoff artifact, not the future app's runtime."""
from pathlib import Path
import hashlib
import json
import re
import sys

root = Path(__file__).resolve().parents[1]
errors = []

def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

manifest_file = root / 'MANIFEST.sha256'
if not manifest_file.is_file():
    errors.append('MANIFEST.sha256 missing')
else:
    for line in manifest_file.read_text(encoding='utf-8').splitlines():
        if not line:
            continue
        checksum, name = line.split('  ', 1)
        file = (root / name).resolve()
        if not file.is_relative_to(root):
            errors.append('Unsafe manifest path: ' + name)
        elif not file.is_file() or digest(file) != checksum:
            errors.append('File missing or changed: ' + name)

snapshot = json.loads((root / 'docs/source-snapshot.json').read_text(encoding='utf-8'))
for name, checksum in snapshot['files'].items():
    file = root / 'parser-source' / name
    if not file.is_file() or digest(file) != checksum:
        errors.append('Original source changed: ' + name)

design = json.loads((root / 'design/manifest.json').read_text(encoding='utf-8'))
if len(design['assets']) != 7:
    errors.append('Expected 7 visual targets')
for asset in design['assets']:
    if not (root / asset['path']).is_file():
        errors.append('Missing visual: ' + asset['path'])

for folder in ['parser-source', 'design', 'docs', 'tools']:
    for file in (root / folder).rglob('*'):
        if not file.is_file():
            continue
        parts = file.relative_to(root).parts
        if any(p in {'.git', '.next', 'node_modules', '.runtime', '__MACOSX'} for p in parts):
            errors.append('Unwanted build/runtime directory: ' + str(file.relative_to(root)))
        if file.name == '.DS_Store' or (file.name.startswith('.env') and file.name != '.env.example'):
            errors.append('Unwanted env/metadata: ' + str(file.relative_to(root)))
        if file.suffix.lower() in {'.db', '.sqlite', '.sqlite3', '.pem', '.key', '.log'}:
            errors.append('Runtime/private file: ' + str(file.relative_to(root)))

prompt = (root / 'PROMPT.md').read_text(encoding='utf-8')
for name in sorted(set(re.findall(r'(?:design|docs|parser-source)/[A-Za-z0-9_./-]+\.(?:md|json|txt|png)', prompt))):
    if not (root / name).is_file():
        errors.append('Broken prompt reference: ' + name)

required = [
    'README.md', 'PROMPT.md', 'design/DESIGN_SPEC.md', 'design/ANIMATIONS.md',
    'design/COMPONENT_NOTES.md', 'docs/PARSER_GUIDE.md', 'docs/ARCHITECTURE_AND_API.md',
    'docs/ACCEPTANCE.md', 'docs/PROMPT_REVIEW.md', 'docs/BASELINE_VALIDATION.md',
    'design/component-references/topology-field.syntax-fixed.tsx.txt',
    'design/component-references/floating-paths.adapted-current.tsx.txt',
    'design/component-references/dot-pattern.typed-reference.tsx.txt',
    'parser-source/package-lock.json', 'parser-source/.env.example',
]
for name in required:
    if not (root / name).is_file():
        errors.append('Required file missing: ' + name)

if errors:
    print('\n'.join(errors), file=sys.stderr)
    raise SystemExit(1)
print('PASS: checksums, original source, 7 visual targets, prompt links and archive exclusions')
