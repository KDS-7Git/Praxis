#!/usr/bin/env bash
# Installs the repo's git hooks. Run once after cloning:  bash scripts/install-hooks.sh
#
# Hooks live here (tracked) rather than in .git/hooks (untracked) so everyone
# gets the same checks. This points git at them via core.hooksPath.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .githooks

cat > .githooks/pre-commit <<'HOOK'
#!/usr/bin/env bash
# Keeps the configuration reference honest.
#
# If a commit touches config.ts or .env.example, the generated reference must be
# regenerated in the same commit — otherwise the docs describe a version of the
# app that no longer exists, which is worse than having no docs.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"

staged="$(git diff --cached --name-only)"
echo "$staged" | grep -qE '^(apps/api/src/config\.ts|\.env\.example)$' || exit 0

echo "[pre-commit] config changed — regenerating the environment reference"
if ! node scripts/gen-env-docs.mjs; then
  echo
  echo "[pre-commit] BLOCKED: .env.example and the code disagree (see above)."
  echo "             Document the variable, or remove it from .env.example."
  exit 1
fi
# Re-stage whatever the generator rewrote.
git add docs/ENV_REFERENCE.md docs/report/praxis-env-reference.tex 2>/dev/null || true
[ -f docs/report/praxis-env-reference.pdf ] && git add docs/report/praxis-env-reference.pdf || true
echo "[pre-commit] environment reference is in sync"
HOOK

chmod +x .githooks/pre-commit
git config core.hooksPath .githooks
echo "installed: .githooks/pre-commit (core.hooksPath set)"
echo "it regenerates docs/ENV_REFERENCE.md + the PDF whenever config.ts or .env.example is committed,"
echo "and blocks the commit if a variable is undocumented."
