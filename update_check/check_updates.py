#!/usr/bin/env python3
"""Checks for updates of all docker images in the compose files.

Only LTS versions are reported. Images without an LTS version are compared with
their newest stable version (see CHANNELS). The script only reads: it doesn't
pull images and doesn't change containers or files.

Exit code: 0 = everything up to date, 1 = updates available, 2 = a check failed
"""
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

import yaml

REPO_DIR = Path(__file__).resolve().parent.parent
COMPOSE_FILES = ['docker-compose.yaml', 'pihole-compose.yaml', 'cicd-compose.yaml']

# channel:  tag that always points to the newest LTS (or stable) version
# lts:      True if the project has LTS versions
# tag:      tag to write into the compose file for a new version. Without it, the
#           channel tag itself is used in the compose file and a pull is enough.
# one_major_at_a_time: major versions must not be skipped
# hub_version: the image doesn't contain its version, look it up on Docker Hub
CHANNELS = {
    'mariadb': {'channel': 'lts', 'lts': True, 'tag': '{major}.{minor}',
                'note': 'the installed Nextcloud version must support it'},
    'jenkins/jenkins': {'channel': 'lts', 'lts': True},
    'nextcloud': {'channel': 'stable', 'lts': False, 'tag': '{major}', 'one_major_at_a_time': True},
    'redis': {'channel': 'alpine', 'lts': False},
    'ghcr.io/caddybuilds/caddy-cloudflare': {'channel': 'latest', 'lts': False},
    'lscr.io/linuxserver/ddclient': {'channel': 'latest', 'lts': False},
    'buanet/iobroker': {'channel': 'latest', 'lts': False, 'tag': 'latest-v{major}'},
    # not "latest", that is InfluxDB 3, a different product
    'influxdb': {'channel': '2', 'lts': False},
    'grafana/grafana': {'channel': 'latest', 'lts': False, 'tag': '{major}.{minor}', 'hub_version': True},
    'pihole/pihole': {'channel': 'latest', 'lts': False, 'tag': '{version}'},
}

MANIFEST_TYPES = ', '.join([
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
])

# docker is installed as a snap, cron doesn't search in that folder
os.environ['PATH'] = os.environ.get('PATH', '/usr/bin:/bin') + ':/snap/bin'

# Python looks up the host name again for every request. Remember the addresses,
# otherwise a slow DNS server makes the check take about a minute.
socket.getaddrinfo = lru_cache(maxsize=None)(socket.getaddrinfo)


class CheckError(Exception):
    pass


def request(url, headers=None, method='GET'):
    req = urllib.request.Request(url, headers={'User-Agent': 'image-update-check'}, method=method)
    for key, value in (headers or {}).items():
        # unredirected: the token must not be sent to the download servers
        req.add_unredirected_header(key, value)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=15) as response:
                return response.read(), response.headers
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == 2:
                raise
        except OSError:
            if attempt == 2:
                raise
        time.sleep(1 + attempt)


def split_image(image):
    """'grafana/grafana:13.2' -> ('grafana/grafana', '13.2')"""
    if '@' in image:
        raise CheckError(f'{image}: images pinned by digest are not supported')
    name, sep, tag = image.rpartition(':')
    if not sep or '/' in tag:
        return image, 'latest'
    return name, tag


class Registry:
    """Read access to one image repository."""

    def __init__(self, name):
        first, _, rest = name.partition('/')
        if rest and ('.' in first or ':' in first):
            self.host, self.repo = first, rest
        else:
            self.host = 'registry-1.docker.io'
            self.repo = name if '/' in name else f'library/{name}'
        self.token = None

    def _login(self, challenge):
        fields = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        query = urllib.parse.urlencode({'service': fields.get('service', ''),
                                        'scope': f'repository:{self.repo}:pull'})
        body, _ = request(f'{fields["realm"]}?{query}')
        answer = json.loads(body)
        self.token = answer.get('token') or answer['access_token']

    def _get(self, path, method='GET'):
        for _ in range(2):
            headers = {'Accept': MANIFEST_TYPES}
            if self.token:
                headers['Authorization'] = f'Bearer {self.token}'
            try:
                return request(f'https://{self.host}/v2/{self.repo}/{path}', headers, method)
            except urllib.error.HTTPError as e:
                if e.code != 401 or self.token:
                    raise
                self._login(e.headers['WWW-Authenticate'])
        raise CheckError(f'{self.repo}: login failed')

    def digest(self, tag):
        # HEAD doesn't count towards the pull limit of Docker Hub
        _, headers = self._get(f'manifests/{tag}', 'HEAD')
        digest = headers['Docker-Content-Digest']
        if not digest:
            raise CheckError(f'{self.repo}:{tag}: registry returned no digest')
        return digest

    def config(self, digest, arch):
        manifest = json.loads(self._get(f'manifests/{digest}')[0])
        if 'manifests' in manifest:
            for entry in manifest['manifests']:
                platform = entry.get('platform', {})
                if platform.get('os') == 'linux' and platform.get('architecture') == arch:
                    manifest = json.loads(self._get(f'manifests/{entry["digest"]}')[0])
                    break
            else:
                raise CheckError(f'{self.repo}: no image for linux/{arch}')
        return json.loads(self._get(f'blobs/{manifest["config"]["digest"]}')[0])['config']

    def hub_version(self, digest, name_filter=''):
        """Full version number of the tag with this digest, None if not found."""
        query = urllib.parse.urlencode({'page_size': 100, 'ordering': 'last_updated', 'name': name_filter})
        body, _ = request(f'https://hub.docker.com/v2/repositories/{self.repo}/tags?{query}')
        for tag in json.loads(body)['results']:
            if tag.get('digest') == digest and re.fullmatch(r'\d+\.\d+\.\d+', tag['name']):
                return tag['name']
        return None


def config_version(name, config):
    """Version from the image label or from an environment variable like REDIS_VERSION."""
    version = (config.get('Labels') or {}).get('org.opencontainers.image.version')
    if not version:
        env = dict(e.split('=', 1) for e in config.get('Env') or [] if '=' in e)
        version = env.get(name.split('/')[-1].upper().replace('-', '_') + '_VERSION')
    return re.sub(r'^v(?=\d)', '', version) if version else None


def version_key(version):
    return tuple(int(n) for n in re.findall(r'\d+', version))


def docker(*args):
    result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=30)
    if result.returncode != 0:
        raise CheckError(result.stderr.strip() or f'docker {args[0]} failed')
    return result.stdout


def check(service, image, container):
    """Returns the running version, the channel name and a list of (new version, what to do)."""
    name, tag = split_image(image)
    rule = CHANNELS.get(name)
    registry = Registry(name)

    # the image the container really runs, not the one the tag points to
    image_id = json.loads(docker('container', 'inspect', container))[0]['Image']
    local = json.loads(docker('image', 'inspect', image_id))[0]
    running_digests = {d.split('@')[1] for d in local['RepoDigests']}
    if not running_digests:
        raise CheckError('the running image was not pulled from a registry')

    use_hub = bool(rule and rule.get('hub_version'))

    def remote_version(digest):
        if use_hub:
            return registry.hub_version(digest)
        return config_version(name, registry.config(digest, local['Architecture']))

    if use_hub:
        running = next(filter(None, (registry.hub_version(d, tag) for d in running_digests)), None)
    else:
        running = config_version(name, local['Config'])

    updates = []

    # 1. a newer image with the same tag
    tag_digest = registry.digest(tag)
    if tag_digest not in running_digests:
        version = remote_version(tag_digest)
        if version and version == running:
            version += ' (rebuilt)'
        updates.append((version or 'unknown', 'pull'))

    # 2. a newer LTS/stable version with another tag
    if not rule:
        return running, 'no rule', updates
    channel = 'LTS' if rule['lts'] else 'stable'
    if tag == rule['channel']:
        return running, channel, updates
    if 'tag' not in rule:
        updates.append(('unknown', f'expected tag "{rule["channel"]}", check CHANNELS'))
        return running, channel, updates

    channel_digest = registry.digest(rule['channel'])
    if channel_digest in running_digests or channel_digest == tag_digest:
        return running, channel, updates
    newest = remote_version(channel_digest)
    if not running or not newest:
        raise CheckError(f'version not found (running: {running}, newest: {newest})')
    if version_key(newest) <= version_key(running):
        return running, channel, updates

    target, hint = newest, []
    major = version_key(running)[0]
    if rule.get('one_major_at_a_time') and version_key(newest)[0] > major + 1:
        step_tag = rule['tag'].format(major=major + 1)
        target = remote_version(registry.digest(step_tag))
        if not target:
            raise CheckError(f'version of {step_tag} not found')
        hint.append(f'one major version at a time, newest is {newest}')
    parts = version_key(target)
    new_tag = rule['tag'].format(version=target, major=parts[0], minor=parts[1])
    if new_tag != tag:
        if rule.get('note'):
            hint.append(rule['note'])
        updates.append((target, f'tag {new_tag}' + (f' ({"; ".join(hint)})' if hint else '')))
    return running, channel, updates


def load_services():
    services = []
    for file in COMPOSE_FILES:
        content = yaml.safe_load((REPO_DIR / file).read_text())
        for service, settings in content['services'].items():
            if 'image' in settings:
                services.append((service, settings['image'].strip(), settings.get('container_name', service)))
    return services


def safe_check(entry):
    try:
        return check(*entry), None
    except (CheckError, OSError, ValueError, KeyError, subprocess.SubprocessError) as e:
        return None, str(e) or type(e).__name__


def main():
    services = load_services()
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(safe_check, services))

    rows = [('SERVICE', 'IMAGE', 'CHANNEL', 'RUNNING', 'NEW', 'ACTION')]
    failed = updates_found = 0
    for (service, image, _), (result, error) in zip(services, results):
        if error:
            failed += 1
            rows.append((service, image, '-', '-', '-', f'CHECK FAILED: {error}'))
            continue
        running, channel, updates = result
        updates_found += bool(updates)
        first = (service, image, channel, running or 'unknown')
        for new, action in updates or [('-', 'up to date')]:
            rows.append((*first, new, action))
            first = ('', '', '', '')

    widths = [max(len(row[i]) for row in rows) for i in range(5)]
    for row in rows:
        print('  '.join([*(cell.ljust(width) for cell, width in zip(row, widths)), row[5]]))

    print(f'\n{updates_found} of {len(services)} services have updates'
          + (f', {failed} checks failed' if failed else '') + '.')
    if updates_found:
        print('Before upgrading, read "Upgrading the containers" in README.md.')
    return 2 if failed else 1 if updates_found else 0


if __name__ == '__main__':
    sys.exit(main())
