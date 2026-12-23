#!/bin/sh
# Creates deploy/.env with fresh secrets and prints your agent and approver tokens once (M15 quickstart).
# Needs only openssl. Re-running refuses to overwrite an existing deploy/.env.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
env_file="$here/.env"
if [ -e "$env_file" ]; then
  echo "deploy/.env already exists; delete it first to start over (this resets your tokens)." >&2
  exit 1
fi
token() { printf '%s_%s' "$1" "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"; }
hash() { printf '%s' "$1" | openssl dgst -sha256 -r | cut -d' ' -f1; }
agent=$(token dh)
approver=$(token dha)
umask 077
cat >"$env_file" <<ENV
POSTGRES_PASSWORD=$(openssl rand -hex 16)
APP_DB_PASSWORD=$(openssl rand -hex 16)
GATE_ENCRYPTION_KEY=$(openssl rand -base64 32)
PUBLIC_URL=http://localhost:8080
AGENT_TOKEN_HASH=$(hash "$agent")
APPROVER_TOKEN_HASH=$(hash "$approver")
ENV
cat <<MSG
Wrote deploy/.env. Your tokens are shown once; keep them somewhere safe.

  Agent token (for Claude Code or another MCP client):
    $agent

  Approver token (sign in at http://localhost:8080/ui):
    $approver

Next:
  docker compose -f deploy/docker-compose.yml up --build
  claude mcp add --transport http drafthold http://localhost:8080/mcp --header "Authorization: Bearer <agent token>"
MSG
