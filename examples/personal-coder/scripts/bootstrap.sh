#!/usr/bin/env bash
# Bootstrap script to run inside your fresh Personal Coder machine (Debian 12 / Node 22).
# Installs dev tooling + latest Claude Code, Codex CLI, Antigravity CLI (agy), gh, and zo.
#
# Usage from your laptop (after `pulumi up`):
#   MACHINE_ID=$(pulumi stack output machineId)
#   zo machine write-bytes --machine-id "$MACHINE_ID" --path /opt/personal-coder/bootstrap.sh --input-file - < scripts/bootstrap.sh
#   zo machine exec --machine-id "$MACHINE_ID" --command "chmod 755 /opt/personal-coder/bootstrap.sh && setsid nohup bash /opt/personal-coder/bootstrap.sh >/var/log/personal-coder-setup.log 2>&1 </dev/null & echo STARTED"
set -euxo pipefail

export DEBIAN_FRONTEND=noninteractive
export HOME=/root
export PATH="/root/.local/bin:/root/.bun/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# 1. System packages + sticky bit on /tmp (required by Codex sandbox/auth)
chmod 1777 /tmp
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl wget gnupg git jq ripgrep fd-find tmux unzip xz-utils \
  build-essential pkg-config libssl-dev libffi-dev python3-dev python3-venv \
  bubblewrap expect psmisc procps lsof less vim nano openssh-client

# Latest GitHub CLI (gh)
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  > /etc/apt/sources.list.d/github-cli.list
apt-get update
apt-get install -y --no-install-recommends gh
[ -x /usr/bin/fdfind ] && ln -sf /usr/bin/fdfind /usr/local/bin/fd

# 2. Modern JS/Python toolchains + Zo CLI
corepack enable
[ -x /root/.bun/bin/bun ] || curl -fsSL https://bun.sh/install | bash
ln -sf /root/.bun/bin/bun /usr/local/bin/bun
ln -sf /root/.bun/bin/bunx /usr/local/bin/bunx

[ -x /root/.local/bin/uv ] || curl -LsSf https://astral.sh/uv/install.sh | sh
ln -sf /root/.local/bin/uv /usr/local/bin/uv
ln -sf /root/.local/bin/uvx /usr/local/bin/uvx
uv python install 3.12

curl -fsSL https://zo.computer/install.sh | sh
ln -sf /root/.local/bin/zo /usr/local/bin/zo

# 3. Latest AI coding CLIs: Claude Code, Codex CLI, Antigravity CLI (agy)
curl -fsSL https://claude.ai/install.sh | bash
[ -x /root/.local/bin/claude ] && ln -sf /root/.local/bin/claude /usr/local/bin/claude

npm install -g @openai/codex@latest

curl -fsSL https://antigravity.google/cli/install.sh | bash
[ -x /root/.local/bin/agy ] && ln -sf /root/.local/bin/agy /usr/local/bin/agy

# 4. Shell profile (keeps GH_TOKEN proxy placeholder fallback for cloned machines)
cat > /etc/profile.d/personal-coder.sh <<'PROF'
export PATH="/root/.local/bin:/root/.bun/bin:/usr/local/bin:$PATH"
export GH_TOKEN="${GH_TOKEN:-zo-proxy-injected}"
export GIT_TERMINAL_PROMPT="${GIT_TERMINAL_PROMPT:-0}"
PROF
chmod 644 /etc/profile.d/personal-coder.sh
grep -q 'personal-coder.sh' /root/.bashrc 2>/dev/null || echo '[ -f /etc/profile.d/personal-coder.sh ] && . /etc/profile.d/personal-coder.sh' >> /root/.bashrc
grep -q 'personal-coder.sh' /root/.profile 2>/dev/null || echo '[ -f /etc/profile.d/personal-coder.sh ] && . /etc/profile.d/personal-coder.sh' >> /root/.profile

git config --global init.defaultBranch main
git config --global safe.directory '*'

# 5. Keep the snapshot lean
apt-get clean
rm -rf /var/lib/apt/lists/*

echo "BOOTSTRAP_DONE"
claude --version
codex --version
agy --version
gh --version | head -1
zo --version
