#!/usr/bin/env bash
set -euo pipefail

# Helper script to run pi-review inside the OCI image with:
# - Read-only repository bind mount (-v <repo>:/workspace:ro)
# - Separate private writable output directory (-v <out>:/output:rw)
# - No Docker socket, host home directory, or Git publishing credentials mounted
# - Default provider: openai-codex (ChatGPT subscription)

IMAGE="${PI_REVIEW_IMAGE:-pi-review:0.1.0}"
REPO_DIR="${PWD}"
OUTPUT_DIR=""
INTERACTIVE="false"
DRY_RUN="false"
PASS_ARGS=()

usage() {
  cat <<'EOF'
Usage: scripts/docker-review.sh [options] [-- <pi-review-args...>]

Options:
  --repo <path>        Repository directory to mount read-only at /workspace (default: $PWD)
  --output-dir <path>  Private writable directory to mount at /output (default: <repo>/.review/runs)
  --image <tag>        OCI image tag (default: pi-review:0.1.0)
  --interactive        Launch interactive Pi session with the coordinator extension loaded
  --dry-run            Print the docker command without executing it
  -h, --help           Show this help message

Examples:
  scripts/docker-review.sh --repo /path/to/repo --output-dir /tmp/review-out -- review --base origin/main
  scripts/docker-review.sh --repo /path/to/repo --output-dir /tmp/review-out --interactive
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      REPO_DIR="$2"
      shift 2
      ;;
    --output-dir)
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --image)
      IMAGE="$2"
      shift 2
      ;;
    --interactive)
      INTERACTIVE="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      PASS_ARGS+=("$@")
      break
      ;;
    *)
      PASS_ARGS+=("$1")
      shift
      ;;
  esac
done

REPO_DIR="$(cd "${REPO_DIR}" && pwd)"
if [[ -z "${OUTPUT_DIR}" ]]; then
  OUTPUT_DIR="${REPO_DIR}/.review/runs"
fi
mkdir -p "${OUTPUT_DIR}"
chmod 0700 "${OUTPUT_DIR}" 2>/dev/null || true
OUTPUT_DIR="$(cd "${OUTPUT_DIR}" && pwd)"

DOCKER_ARGS=(
  run --rm
  --security-opt no-new-privileges:true
  --cap-drop ALL
  --read-only
  --tmpfs /tmp:rw,noexec,nosuid
  -v "${REPO_DIR}:/workspace:ro"
  -v "${OUTPUT_DIR}:/output:rw"
  -w /workspace
  -e "PI_REVIEW_PROVIDER=${PI_REVIEW_PROVIDER:-openai-codex}"
)

if [[ -n "${PI_REVIEW_MODEL:-}" ]]; then
  DOCKER_ARGS+=(-e "PI_REVIEW_MODEL=${PI_REVIEW_MODEL}")
fi

if [[ -n "${OPENAI_API_KEY:-}" ]]; then
  DOCKER_ARGS+=(-e "OPENAI_API_KEY=${OPENAI_API_KEY}")
fi

if [[ "${INTERACTIVE}" == "true" ]]; then
  DOCKER_ARGS+=(-it --entrypoint pi "${IMAGE}" -e /app/dist/src/coordinator/index.js)
  if [[ ${#PASS_ARGS[@]} -gt 0 ]]; then
    DOCKER_ARGS+=("${PASS_ARGS[@]}")
  fi
else
  if [[ ${#PASS_ARGS[@]} -eq 0 ]]; then
    PASS_ARGS=(review --repo /workspace --output-dir /output)
  else
    # Ensure headless subcommands default to /workspace and /output when not explicitly passed
    case "${PASS_ARGS[0]}" in
      review|list|show|export|resume|verify)
        PASS_ARGS+=(--repo /workspace --output-dir /output)
        ;;
    esac
  fi
  DOCKER_ARGS+=("${IMAGE}" "${PASS_ARGS[@]}")
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  printf 'docker'
  printf ' %q' "${DOCKER_ARGS[@]}"
  printf '\n'
  exit 0
fi

exec docker "${DOCKER_ARGS[@]}"
