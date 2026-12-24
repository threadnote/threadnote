#!/bin/sh
# One-shot setup of the local team memory replica. It runs in the git server image and writes, once per volume set:
# the two bearer tokens and the Git token (random test values, never real credentials), the SSH key of the writer and
# the host key of the git server, the server configs, and three seeded bare share repositories.
set -eu

umask 077
mkdir -p /run/replica/bearer /run/replica/git-token /run/replica/ssh /run/replica/config /run/replica/gitkeys /srv/git

random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
[ -s /run/replica/bearer/token ] || random > /run/replica/bearer/token
[ -s /run/replica/bearer/read-only ] || random > /run/replica/bearer/read-only
[ -s /run/replica/git-token/token ] || random > /run/replica/git-token/token
[ -f /run/replica/gitkeys/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /run/replica/gitkeys/ssh_host_ed25519_key
[ -f /run/replica/ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C threadnote-replica-writer -f /run/replica/ssh/id_ed25519
printf 'gitserver %s\n' "$(cut -d' ' -f1,2 /run/replica/gitkeys/ssh_host_ed25519_key.pub)" > /run/replica/ssh/known_hosts
[ -f /run/replica/gitkeys/authorized_keys ] || cp /run/replica/ssh/id_ed25519.pub /run/replica/gitkeys/authorized_keys

store='"objectStore": {"bucket": "threadnote-team-memory", "prefix": "replica", "region": "us-east-1", "endpoint": "http://s3:8333"}'
tokens='"bearerTokens": [
    {"label": "gateway", "tokenFile": "/var/run/secrets/threadnote/bearer/token"},
    {"label": "common-portal", "tokenFile": "/var/run/secrets/threadnote/bearer/read-only", "writes": false}
  ]'
# Personal tokens come from the test issuer. Alice writes to one share and has handoffs; Bob reads another share only;
# Dana may only propose to the share that Bob reads.
identity='"identity": {
    "issuer": "http://issuer:9000",
    "jwksUrl": "http://issuer:9000/jwks.json",
    "audience": "threadnote-team-memory",
    "publicUrl": "http://team-memory.replica.test/mcp"
  },
  "people": [
    {"label": "alice", "subject": "replica|alice-subject", "shares": {"threadnote": "write"}, "handoffs": "write"},
    {"label": "bob", "subject": "replica|bob-subject", "shares": {"platform": "read"}},
    {"label": "dana", "subject": "replica|dana-subject", "shares": {"platform": "propose"}}
  ]'
# The share `archive` has no `remoteWrites`, so it takes no durable write of a remote agent.
shares='"shares": [
    {"id": "threadnote", "remote": "ssh://git@gitserver/srv/git/threadnote-memory.git", "remoteWrites": true},
    {"id": "platform", "remote": "ssh://git@gitserver/srv/git/platform-memory.git", "remoteWrites": true, "remoteProposals": true},
    {"id": "archive", "remote": "ssh://git@gitserver/srv/git/archive-memory.git"}
  ]'
# `docker compose start` runs this script again, so a config that the smoke changed must stay.
# A complete file gets the name at once, so an interrupted first run leaves no partial config.
config() {
  if [ -f "$1" ]; then
    cat > /dev/null
  else
    cat > "$1.new"
    mv "$1.new" "$1"
  fi
}
config /run/replica/config/config.json <<JSON
{
  "version": 1,
  ${tokens},
  ${identity},
  ${store},
  ${shares}
}
JSON
config /run/replica/config/reader.json <<JSON
{
  "version": 1,
  ${tokens},
  ${identity},
  "writerUrl": "http://writer:8080",
  ${store},
  ${shares}
}
JSON

# A seeded share: one durable memory per repository on main, as a laptop `threadnote share publish` leaves it.
seed() {
  repo="/srv/git/$1-memory.git"
  [ -d "$repo" ] && return 0
  git init -q --bare -b main "$repo"
  work="$(mktemp -d)"
  git -C "$work" init -q -b main
  dir="$work/durable/projects/$2"
  mkdir -p "$dir"
  printf 'MEMORY\nkind: durable\nstatus: active\nproject: %s\ntopic: %s\nmemory_id: tn_%s_%s\n\n%s\n' \
    "$2" "$3" "$1" "$(echo "$3" | tr - _)" "$4" > "$dir/$3.md"
  git -C "$work" add -A
  git -C "$work" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m "Seed $1 share"
  git -C "$work" push -q "$repo" main
  rm -rf "$work"
}
seed threadnote threadnote release-train 'The release train leaves every Thursday at noon.'
seed platform payments deploy-window 'Payments deploys only between 09:00 and 15:00 UTC.'
seed archive ledger retention 'The ledger keeps closed accounts for seven years.'

chown -R 2000:2000 /srv/git
chown -R 10001:10001 /run/replica/bearer /run/replica/git-token /run/replica/ssh /run/replica/config
chmod 0755 /run/replica/bearer /run/replica/git-token /run/replica/ssh /run/replica/config
chmod 0444 /run/replica/bearer/token /run/replica/bearer/read-only /run/replica/config/config.json /run/replica/config/reader.json
chmod 0400 /run/replica/git-token/token /run/replica/ssh/id_ed25519
chmod 0444 /run/replica/ssh/known_hosts
chmod 0755 /run/replica/gitkeys
chmod 0644 /run/replica/gitkeys/authorized_keys
echo 'replica init done'
