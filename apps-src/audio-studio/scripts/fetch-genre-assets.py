#!/usr/bin/env python3
"""Fetch the small, hash-pinned genre subset into an Audio Studio workspace."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import urllib.request
import wave

parser = argparse.ArgumentParser()
parser.add_argument('workspace', type=Path, help='Audio Studio workspace directory')
parser.add_argument('--ffmpeg', default='ffmpeg')
args = parser.parse_args()
manifest = json.loads((Path(__file__).resolve().parent.parent / 'library/genre-assets.json').read_text(encoding='utf-8'))
if sum(item['bytes'] for item in manifest['files']) > 300_000_000:
    raise SystemExit('Manifest exceeds 300 MB; request approval before download.')
target = args.workspace.resolve() / 'assets' / 'genre-palettes'
target.mkdir(parents=True, exist_ok=True)
for item in manifest['files']:
    dest = target / item['name']
    if dest.exists() and hashlib.sha256(dest.read_bytes()).hexdigest() == item['sha256']:
        continue
    with urllib.request.urlopen(urllib.request.Request(item['url'], headers={'User-Agent': 'AudioStudio'}), timeout=30) as response:
        data = response.read(item['bytes'] + 1)
    if len(data) != item['bytes'] or hashlib.sha256(data).hexdigest() != item['sha256']:
        raise SystemExit('Size or hash mismatch: ' + item['name'])
    dest.write_bytes(data)
    print('Fetched', item['name'])
for stem, pcm, width, rate, key in [('break', 's16le', 2, 44100, 'breakWavSha256'), ('salamander-c4', 's24le', 3, 48000, 'pianoWavSha256')]:
    raw = subprocess.check_output([args.ffmpeg, '-v', 'error', '-i', str(target / (stem + '.flac')), '-f', pcm, '-acodec', 'pcm_' + pcm, '-'])
    with wave.open(str(target / (stem + '.wav')), 'wb') as out:
        out.setnchannels(2)
        out.setsampwidth(width)
        out.setframerate(rate)
        out.writeframes(raw)
    if hashlib.sha256((target / (stem + '.wav')).read_bytes()).hexdigest() != manifest[key]:
        raise SystemExit('Converted WAV hash mismatch: ' + stem)
print('Verified', len(manifest['files']), 'source assets and break.wav in', target)
