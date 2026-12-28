SHELL := /bin/bash

VERSION ?=
NPM_TAG ?= latest
NPM_ACCESS ?= public
RELEASE_REMOTE ?= origin
CORE_PACKAGE := @surprisal/hyperchart
CLAUDE_PACKAGE := @surprisal/claude-hyperchart
PI_DURABLE_PACKAGE := @surprisal/pi-durable-hyperchart
PI_PACKAGE := @surprisal/pi-hyperchart

.PHONY: help release-prepare release-dry-run release-publish release-resume release release-gate _require-version _release-clean _confirm-publish _confirm-resume _assert-unpublished _check-release-tag _tag-release

help:
	@printf '%s\n' \
	  'Release workflow:' \
	  '  make release-prepare VERSION=0.2.0' \
	  '      Update versions and run every release gate.' \
	  '  git add ... && git commit -m "release: 0.2.0"' \
	  '  make release-publish VERSION=0.2.0 CONFIRM=publish-0.2.0' \
	  '      Publish core, then Claude, then Pi Durable, then Pi; create and push annotated tag v0.2.0.' \
	  '  make release-resume VERSION=0.2.0 CONFIRM=resume-0.2.0' \
	  '      Publish missing packages, then create/push the same release tag idempotently.' \
	  '' \
	  'Optional: NPM_TAG=next NPM_ACCESS=public RELEASE_REMOTE=origin'

_require-version:
	@if [[ -z "$(VERSION)" ]]; then echo 'VERSION is required, for example VERSION=0.2.0' >&2; exit 2; fi
	@if [[ "$(VERSION)" == *-* && "$(NPM_TAG)" == 'latest' ]]; then echo 'Pre-releases require an explicit non-latest NPM_TAG, for example NPM_TAG=next' >&2; exit 2; fi

_release-clean:
	@node scripts/check-release-clean.mjs

_assert-unpublished:
	@if npm view '$(CORE_PACKAGE)@$(VERSION)' version >/dev/null 2>&1; then echo '$(CORE_PACKAGE)@$(VERSION) already exists' >&2; exit 2; fi
	@if npm view '$(CLAUDE_PACKAGE)@$(VERSION)' version >/dev/null 2>&1; then echo '$(CLAUDE_PACKAGE)@$(VERSION) already exists' >&2; exit 2; fi
	@if npm view '$(PI_DURABLE_PACKAGE)@$(VERSION)' version >/dev/null 2>&1; then echo '$(PI_DURABLE_PACKAGE)@$(VERSION) already exists' >&2; exit 2; fi
	@if npm view '$(PI_PACKAGE)@$(VERSION)' version >/dev/null 2>&1; then echo '$(PI_PACKAGE)@$(VERSION) already exists' >&2; exit 2; fi

_confirm-publish:
	@if [[ "$(CONFIRM)" != "publish-$(VERSION)" ]]; then echo 'Publishing requires CONFIRM=publish-$(VERSION)' >&2; exit 2; fi

_confirm-resume:
	@if [[ "$(CONFIRM)" != "resume-$(VERSION)" ]]; then echo 'Resuming requires CONFIRM=resume-$(VERSION)' >&2; exit 2; fi

_check-release-tag:
	@RELEASE_REMOTE='$(RELEASE_REMOTE)' node scripts/tag-release.mjs --check '$(VERSION)'

_tag-release:
	@RELEASE_REMOTE='$(RELEASE_REMOTE)' node scripts/tag-release.mjs '$(VERSION)'

release-gate: _require-version
	@node scripts/set-release-version.mjs --check '$(VERSION)'
	npm run check:release
	npm run build-storybook
	@node scripts/check-release-audit.mjs

release-dry-run: _require-version
	@node scripts/set-release-version.mjs --check '$(VERSION)'
	npm publish --dry-run --workspace '$(CORE_PACKAGE)'
	npm publish --dry-run --workspace '$(CLAUDE_PACKAGE)'
	npm publish --dry-run --workspace '$(PI_DURABLE_PACKAGE)'
	npm publish --dry-run --workspace '$(PI_PACKAGE)'

release-prepare: _require-version _release-clean _assert-unpublished _check-release-tag
	@node scripts/set-release-version.mjs '$(VERSION)'
	@$(MAKE) release-gate VERSION='$(VERSION)' NPM_TAG='$(NPM_TAG)' NPM_ACCESS='$(NPM_ACCESS)'
	@$(MAKE) release-dry-run VERSION='$(VERSION)' NPM_TAG='$(NPM_TAG)' NPM_ACCESS='$(NPM_ACCESS)'
	@printf '\nVersion %s is prepared. Review and commit the release changes, then run:\n  make release-publish VERSION=%s CONFIRM=publish-%s NPM_TAG=%s\n' '$(VERSION)' '$(VERSION)' '$(VERSION)' '$(NPM_TAG)'

release-publish: _require-version _release-clean _confirm-publish _check-release-tag
	@node scripts/set-release-version.mjs --check '$(VERSION)'
	@npm whoami >/dev/null
	@$(MAKE) release-gate VERSION='$(VERSION)' NPM_TAG='$(NPM_TAG)' NPM_ACCESS='$(NPM_ACCESS)'
	@$(MAKE) release-dry-run VERSION='$(VERSION)' NPM_TAG='$(NPM_TAG)' NPM_ACCESS='$(NPM_ACCESS)'
	npm publish --workspace '$(CORE_PACKAGE)' --access '$(NPM_ACCESS)' --tag '$(NPM_TAG)'
	npm publish --workspace '$(CLAUDE_PACKAGE)' --access '$(NPM_ACCESS)' --tag '$(NPM_TAG)'
	npm publish --workspace '$(PI_DURABLE_PACKAGE)' --access '$(NPM_ACCESS)' --tag '$(NPM_TAG)'
	npm publish --workspace '$(PI_PACKAGE)' --access '$(NPM_ACCESS)' --tag '$(NPM_TAG)'
	@$(MAKE) _tag-release VERSION='$(VERSION)' RELEASE_REMOTE='$(RELEASE_REMOTE)'
	@printf '\nPublished %s, %s, %s, and %s at %s with npm tag %s; pushed git tag v%s to %s.\n' '$(CORE_PACKAGE)' '$(CLAUDE_PACKAGE)' '$(PI_DURABLE_PACKAGE)' '$(PI_PACKAGE)' '$(VERSION)' '$(NPM_TAG)' '$(VERSION)' '$(RELEASE_REMOTE)'

release-resume: _require-version _release-clean _confirm-resume _check-release-tag
	@node scripts/set-release-version.mjs --check '$(VERSION)'
	@npm whoami >/dev/null
	@$(MAKE) release-gate VERSION='$(VERSION)' NPM_TAG='$(NPM_TAG)' NPM_ACCESS='$(NPM_ACCESS)'
	@if npm view '$(CORE_PACKAGE)@$(VERSION)' version >/dev/null 2>&1; then true; else echo '$(CORE_PACKAGE)@$(VERSION) is not published; run release-publish instead' >&2; exit 2; fi
	@for pkg in '$(CLAUDE_PACKAGE)' '$(PI_DURABLE_PACKAGE)' '$(PI_PACKAGE)'; do \
	  if npm view "$$pkg@$(VERSION)" version >/dev/null 2>&1; then \
	    echo "$$pkg@$(VERSION) is already published; skipping"; \
	  else \
	    npm publish --dry-run --workspace "$$pkg" && \
	    npm publish --workspace "$$pkg" --access '$(NPM_ACCESS)' --tag '$(NPM_TAG)' || exit 2; \
	  fi; \
	done
	@$(MAKE) _tag-release VERSION='$(VERSION)' RELEASE_REMOTE='$(RELEASE_REMOTE)'
	@printf '\nResumed release %s with npm tag %s; pushed git tag v%s to %s.\n' '$(VERSION)' '$(NPM_TAG)' '$(VERSION)' '$(RELEASE_REMOTE)'

release: release-publish
