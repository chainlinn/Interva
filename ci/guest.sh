#!/usr/bin/env bash
# Disposable Debian guest only. No production hosts, keys or credentials.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
work=$(mktemp -d)
cleanup() {
    if [[ -f $work/pid ]]; then kill "$(<"$work/pid")" || true; fi
    rm -rf "$work"
}
trap cleanup EXIT
CGO_ENABLED=0 go build -o "$work/am" ./cmd/am
cd "$work"
cloud=https://cloud.debian.org/images/cloud/trixie/latest
img=debian-13-generic-amd64.qcow2
curl -fSsL --retry 3 "$cloud/$img" -o "$img"
curl -fSsL --retry 3 "$cloud/SHA512SUMS" | awk -v img="$img" '$2 == img' | sha512sum -c -
qemu-img resize "$img" 10G
ssh-keygen -q -t ed25519 -N '' -f client
ssh-keygen -q -t ed25519 -N '' -f host
cat > user-data <<EOF
#cloud-config
ssh_pwauth: false
disable_root: false
ssh_keys:
  ed25519_private: |
$(awk '{print "    " $0}' host)
  ed25519_public: $(<host.pub)
users:
  - name: root
    ssh_authorized_keys:
      - $(<client.pub)
EOF
printf 'instance-id: interva-ci\nlocal-hostname: interva-ci\n' > meta-data
cloud-localds seed.img user-data meta-data
printf '[127.0.0.1]:2222 %s\n' "$(<host.pub)" > known_hosts
cat > config <<EOF
Host guest
  HostName 127.0.0.1
  Port 2222
  User root
  ConnectTimeout 4
  BatchMode yes
  IdentitiesOnly yes
  IdentityFile $work/client
  StrictHostKeyChecking yes
  UserKnownHostsFile $work/known_hosts
EOF
# Use an isolated SSH configuration for both am and the test driver.
printf '#!/bin/sh\nexec /usr/bin/ssh -F %s/config "$@"\n' "$work" > ssh
chmod 700 ssh
export PATH="$work:$PATH"
qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 2048 -display none -serial file:console.log \
    -drive "file=$img,format=qcow2,if=virtio" -drive file=seed.img,format=raw,if=virtio \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:2222-:22 -daemonize -pidfile "$work/pid"

wait_boot() {
    local old=$1 boot
    for _ in {1..80}; do
        if boot=$(ssh guest 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null) && [[ -n $boot && $boot != "$old" ]]; then
            echo "$boot"
            return 0
        fi
        sleep 2
    done
    echo 'Guest startup timed out' >&2
    return 1
}

before=$(wait_boot '')
ssh guest 'cloud-init status --wait && test "$(hostname -s)" = interva-ci'
if am doctor --host guest --json > before.json; then exit 1; fi
jq -e '.error == "docker_cli_missing"' before.json
am host init --host guest --json | jq -e '.action == "initialized"'
am host init --host guest --json | jq -e '.action == "unchanged"'
am up --host guest --json > first.json
jq -e '.action == "created" and .container.health == "healthy"' first.json
id=$(jq -r .container.id first.json)
am up --host guest --json | jq -e --arg id "$id" '.action == "unchanged" and .container.id == $id'
ssh guest 'docker exec interva-default touch /home/meeting/ci-marker /workspace/ci-marker'
ssh guest 'test "$(hostname -s)" = interva-ci && systemctl reboot --no-block' || true
after=$(wait_boot "$before")
echo "Debian rebooted: $before -> $after"
ssh guest 'timeout 100 sh -c '\''until docker inspect --format "{{.State.Health.Status}}" interva-default 2>/dev/null | grep -qx healthy; do sleep 2; done'\'''
am status --host guest --json | jq -e --arg id "$id" '.container.id == $id and .container.health == "healthy"'
if am rm --host guest --json > remove.json; then exit 1; fi
jq -e '.error == "stop_required"' remove.json
am stop --host guest --json
am rm --host guest --json
am up --host guest --json | jq -e --arg id "$id" '.container.id != $id and .container.health == "healthy"'
ssh guest 'docker exec interva-default test -f /workspace/ci-marker && docker exec interva-default test -f /home/meeting/ci-marker'
am stop --host guest --json
am rm --host guest --json
am purge --host guest --confirm default --json
ssh guest 'test -z "$(docker volume ls -q --filter label=io.interva.managed-by=am)"'
ssh guest 'docker volume create interva-default-profile'
if am up --host guest --json > conflict.json; then exit 1; fi
jq -e '.error == "volume_name_conflict"' conflict.json
ssh guest 'docker create --name interva-default ghcr.io/chainlinn/interva-runtime:dev'
if am rm --host guest --json > conflict.json; then exit 1; fi
jq -e '.error == "container_name_conflict"' conflict.json
ssh guest 'docker inspect interva-default >/dev/null && docker volume inspect interva-default-profile >/dev/null'
