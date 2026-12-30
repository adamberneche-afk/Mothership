"""Writes the files a new spoke starts with, into the current folder.

The hub pulls: it reads every spoke in its spokes.json on its own timer, so
a spoke needs no workflow and no secret. A Vercel hub has no timer, and only
with --hub-url is the hand-run workflow that calls one written as well.
"""
import argparse
import os

FILES = {
    "NORTH_STAR.md": "# Project North Star\n\n## Core Benefit\n[Describe the primary value this specific app provides]\n\n## Emotional Outcome\n[How should the user feel while using this?]",
    "lessons.md": "# Local Lessons Learned\n\n- [Date]: Spoke initialized and linked to Hub.",
    "ai_decision_log.json": "[]",
}

# For a Vercel hub only. The hub's address is a secret read when it runs, not
# written into the file. It has no schedule on purpose: an earlier scheduled
# version filed ~1,974 made-up issues (see the hub's lessons.md, 2026-08-05).
CALL_HUB_PATH = ".github/workflows/call-hub.yml"
CALL_HUB_WORKFLOW = '''name: Ping CTO Hub
# The automatic schedule is deliberately NOT enabled here - see the comment
# in setup_spoke.py that generated this file. Trigger manually via
# workflow_dispatch when you want a hub run; only add a schedule as its own
# explicit decision, separate from this initial setup.
on:
  workflow_dispatch:
    inputs:
      mode:
        description: 'Mode to send to the hub'
        required: true
        default: 'debug'
        type: choice
        options:
          - debug
          - hunt
          - refactor

jobs:
  call-central-brain:
    runs-on: ubuntu-latest
    steps:
      - name: Send Payload to Hub
        env:
          VERCEL_URL: ${{ secrets.VERCEL_URL }}
          # Only needed if the hub's Vercel deployment has Deployment
          # Protection enabled - see README.md on the hub repo.
          VERCEL_BYPASS_TOKEN: ${{ secrets.VERCEL_BYPASS_TOKEN }}
          # Multi-tenancy caller auth (see the hub's lessons.md multi-tenancy
          # entry) - REQUIRED as of the hub's live deployment. Every spoke
          # currently maps to the "default" tenant, and "default" now has a
          # callerKeyRef configured (tenants.json) - a request with no key,
          # or the wrong one, gets a 401 from the hub. Ask whoever operates
          # the hub for the current DEFAULT_TENANT_CALLER_KEY value and set
          # it as this repo's TENANT_CALLER_KEY secret before triggering
          # this workflow for real.
          TENANT_CALLER_KEY: ${{ secrets.TENANT_CALLER_KEY }}
        run: |
          curl -X POST "${VERCEL_URL}/api/autonomous_agent" \\
            -H "Content-Type: application/json" \\
            -H "x-vercel-protection-bypass: ${VERCEL_BYPASS_TOKEN}" \\
            -d '{
              "owner": "${{ github.repository_owner }}",
              "repo": "${{ github.event.repository.name }}",
              "mode": "${{ inputs.mode }}",
              "callerKey": "${{ secrets.TENANT_CALLER_KEY }}"
            }'
'''


def write_new(path, content):
    """Writes a file, but never over one that is already there."""
    if os.path.exists(path):
        print(f"Kept:    {path} (already there)")
        return
    if os.path.dirname(path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as file:
        file.write(content)
    print(f"Created: {path}")


def setup_spoke(hub_url=None):
    for path, content in FILES.items():
        write_new(path, content)
    if hub_url:
        write_new(CALL_HUB_PATH, CALL_HUB_WORKFLOW)

    print("\nNEXT STEPS:")
    print("1. Commit and push these files to this repository.")
    print("2. In the hub's repository, add this one to spokes.json with status \"active\".")
    print("   Required: the hub reviews only the repositories listed there.")
    print("3. Check that the hub's GLOBAL_GITHUB_TOKEN can read this repository.")
    if not hub_url:
        print("The hub picks it up on its next poll. Nothing else is needed here.")
        return
    print("4. For your Vercel hub, add these under Settings > Secrets and variables > Actions:")
    print(f"   - VERCEL_URL: {hub_url}")
    print("   - TENANT_CALLER_KEY: the hub's DEFAULT_TENANT_CALLER_KEY. Without it")
    print("     the hub answers 401.")
    print("   - VERCEL_BYPASS_TOKEN: only if the hub's Vercel deployment has")
    print("     Deployment Protection (its 'Protection Bypass for Automation' secret).")
    print("5. Run the 'Ping CTO Hub' workflow by hand to test it. In dry-run mode,")
    print("   the default, the hub reports what it would file and files nothing.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Set up a spoke repository for the hub.")
    parser.add_argument("--hub-url", help="Only for a Vercel hub: its address (e.g., https://your-hub-name.vercel.app)")
    setup_spoke(parser.parse_args().hub_url)
