# Liquibase Reusable Workflows

## Introduction to GitHub Actions

With [GitHub Actions](https://github.com/features/actions), you can create custom workflows for the
software development lifecycle directly in your Github repository. These workflows consist of
different tasks, called actions, that can be executed automatically when certain events occur.

At Liquibase, we use GitHub Actions for a wide range of tasks involved in the build, test, and release of extensions.

## About reusable workflows

To avoid code duplication of GitHub Actions workflow files across thousands of repositories, we
utilize [reusable workflows](https://docs.github.com/en/actions/using-workflows/reusing-workflows).
This allows us to DRY (don't repeat yourself) configurations, so we don't have to copy and paste
workflows from one repository to another.

## Calling reusable workflows

In the calling workflow file, use the `uses` property to specify the location and version of a
reusable workflow file to run as a job.

```yml
name: { Job name }
on:
  pull_request:
jobs:
  { workflow }:
    uses: liquibase/build-logic/.github/workflows/{workflow}.yml@main
```

### Calling reusable workflows with parameters

`os-extension-test.yml` and `pro-extension-test.yml` are triggered by a workflow call event and runs tests for Liquibase extensions (os/pro) on different Java versions and operating systems. The `java` input specifies the Java versions to test, and the `os` input specifies the operating systems to test. Both inputs are required and have default values.

```yml
name: { Job name }
on:
  pull_request:
jobs:
  { workflow }:
    uses: liquibase/build-logic/.github/workflows/{workflow}.yml@main
    with:
      java: "[17, 18]"
      os: '["ubuntu-latest", "windows-latest"]'
```

If inputs are not provided, `'[8, 11, 17, 18]'` and `'["ubuntu-latest", "windows-latest"]'` will be used as default values

`package-deb.yml` is triggered by a workflow call event and runs some Maven goals needed to create and distribute `deb` packages. It has several inputs:

- **groupId**: Value from the `groupId` field in the pom file. i.e. `org.liquibase`
- **artifactId**: Value from the `artifactId` field in the pom file. i.e. `liquibase`
- **version**: Value from the `version` field in the pom file. i.e `4.23.1`

## 🔐 Vault secrets

Since TECHOPS-1296 no workflow here reads the `/vault/liquibase` or `/vault/devops` blobs. A job assumes one role per credential it needs and reads only that credential's grouped secret, `/vault/grouped/<group>`.

- The role ARN is composed from the org secret `VAULT_AWS_ACCOUNT_ID`; callers keep `secrets: inherit` and change nothing.
- `package.yml` is the exception: its Chocolatey and Ansible jobs call deploy workflows that read the role ARNs from the caller's `VAULT_GROUPED_CHOCOLATEY_ROLE_ARN`, `VAULT_GROUPED_ANSIBLE_ROLE_ARN` and `VAULT_GROUPED_GITHUB_APP_LIQUIBASE_ROLE_ARN` secrets.
  Those jobs run only when the caller is liquibase/liquibase or liquibase/liquibase-pro, which hold the secrets and are in those groups' trust.
- Pin `liquibase/build-logic/...@main`. A tag or sha cannot assume the roles.
- A key read through `env.` must come from a group the job requests, or it resolves to an empty string. Add the group's read when you add a key.

### 🍴 Fork PRs

A `pull_request` from a fork gets no secrets and no OIDC token. The guard is `github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository`. In a called workflow `github` is the caller's, so the guard sees the extension repo's PR.

| Workflow | What a fork PR does |
|---|---|
| `os-extension-test.yml`, `codeql.yml` | Skip the vault and GitHub Packages settings steps and build from Maven Central only |
| `lth-docker.yml` | Skips the Pro license read and runs the harness with an empty `LIQUIBASE_PRO_LICENSE_KEY`. Skips the Test Reporter check run, which needs a write token; results stay in the job log |
| `sonar-scan.yml`, `fossa_ai.yml` | Skip the job. The skipped check still passes a required status check |
| `extension-attach-artifact-release.yml` | A merged fork PR skips every job; the push to main attaches the artifact |

Same-repo, Dependabot, push, schedule and dispatch runs are unchanged. Copy the guard into any new vault step that runs on `pull_request`.

## 🧩 Composite Action Wrappers

To reduce Dependabot noise and centralize SHA management, this repo provides **composite action wrappers** for high-frequency third-party actions. Instead of every repo pinning SHAs individually, repos reference the wrapper — and SHAs are updated in one place.

### 📦 Available Wrappers

| Wrapper | Wraps | Usage |
|---------|-------|-------|
| `checkout` | `actions/checkout` | `uses: liquibase/build-logic/.github/actions/checkout@main` |
| `setup-java` | `actions/setup-java` | `uses: liquibase/build-logic/.github/actions/setup-java@main` |
| `configure-aws-credentials` | `aws-actions/configure-aws-credentials` | `uses: liquibase/build-logic/.github/actions/configure-aws-credentials@main` |
| `setup-aws-vault` | grouped vault role + one `/vault/grouped/<group>` read | `uses: liquibase/build-logic/.github/actions/setup-aws-vault@<commit-sha> # main` with `group` and either `role-arn` (repo secret `VAULT_GROUPED_<GROUP>_ROLE_ARN`) or `aws-account-id`; optional `caller-role-arn` (caller repo secret `VAULT_GROUPED_<GROUP>_BUILD_LOGIC_ROLE_ARN`, TECHOPS-1300) is tried first and falls back to the group role with a warning; optional `keys` exports only those keys, under the names a whole-group read gives them. The role's credentials and `AWS_REGION`/`AWS_DEFAULT_REGION` are not left in the job env. `keys` runs bash, `aws`, `jq` and `openssl` inside the job's container; the whole-group read needs none of them |
| `setup-google-credentials` | Google Cloud credentials | `uses: liquibase/build-logic/.github/actions/setup-google-credentials@main` |
| `claude-wif` | Claude API auth through workload identity federation, for jobs that run `claude` or an Anthropic SDK directly (no API key). See the requirements at the top of its `action.yml` | `uses: liquibase/build-logic/.github/actions/claude-wif@<commit-sha> # main` (liquibase org repos must pin actions to a full commit SHA) |

### 🚀 Usage Example

**Before** (every repo pins its own SHA):
```yml
- uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.2
  with:
    fetch-depth: 0
```

**After** (SHA managed centrally in build-logic):
```yml
- uses: liquibase/build-logic/.github/actions/checkout@main
  with:
    fetch-depth: 0
```

### 🔄 How SHA Updates Work

1. Dependabot monitors each composite action directory in `build-logic`
2. When a new version is released, Dependabot opens **one PR** in `build-logic`
3. After merge, all calling repos automatically use the updated SHA on next run
4. No more N Dependabot PRs across N repos for the same action update! 🎉

### ⚠️ Important Notes

- Composite actions can only contain **steps**, not jobs
- Calling repos reference wrappers with `@main` — a bad merge to `build-logic` affects all repos simultaneously
- Always test composite action changes thoroughly before merging
- Each wrapper passes through the full set of upstream inputs — see the `action.yml` for all available parameters

## Example Build/Test/Release Extension Workflow

```mermaid
graph LR
    A[Feature Branch] -. Open Pull Request .-> B[Build Artifact, Test Matrix] & C[SonarCloud Scan]
    B & C -. Close Pull Request .-> D[Attach Artifact to Draft Release]
    D -. Push to Main .-> E[Create Draft Release] & F[SonarCloud Scan]
    E & F -. Publish Release .-> G[Release to Maven Central]
```

Please review the below table of reusable workflows and their descriptions:

| Workflow                                | Description                                                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `build-artifact.yml`                    | Runs maven build and saves artifacts                                                                                    |
| `build-extension-jar.yml`               | Builds and deploys extension JARs to GitHub Package Manager                                                             |
| `cleanup-individual-artifacts.yml`      | Cleans up individual OS-specific artifacts across multiple operating systems                                            |
| `create-release.yml`                    | Runs Release Drafter to auto create draft release notes                                                                 |
| `dependabot-automerge.yml` | Automatically merges Dependabot PRs for minor and patch updates                                                                      |
| `fossa_ai.yml`                          | Runs FOSSA Scan for AI Generated Code                                                                                   |
| `ephemeral-cloud-infra.yml`             | Creates/Destroys test automation cloud infrastructure                                                                   |
| `extension-attach-artifact-release.yml` | Attaches a tested artifact to the draft release. Receives a `zip` input to upload generated zip files                   |
| `extension-release-prepare.yml`         | Prepares extension release artifacts                                                                                    |
| `extension-release-published.yml`       | Publishes a release to Maven Central                                                                                    |
| `extension-release-rollback.yml`        | Rolls back a failed extension release                                                                                   |
| `extension-update-version.yml`          | Updates release and development `pom.xml` versions                                                                      |
| `fossa.yml`                             | Runs FOSSA license compliance checks and uploads reports                                                                |
| `fossa_ai.yml`                          | Scans code for AI-generated content and runs FOSSA license compliance                                                   |
| `generate-upload-fossa-report.yml`      | Generates and uploads license reports to FOSSA                                                                          |
| `lth-docker.yml`                        | Runs Liquibase Test Harness on Docker-based databases                                                                   |
| `extension-automated-release.yml`       | Unified workflow for OSS and commercial extension releases with automatic publishing to Maven Central |
| `os-extension-test.yml`                 | Unit tests across build matrix on previously built artifact                                                             |
| `owasp-scanner.yml`                     | Runs vulnerability scans using OWASP dependency checker                                                                 |
| `package.yml`                           | Creates and distributes Linux packages (deb, rpm) and updates platform-specific repositories                            |
| `package-deb.yml`                       | Creates and uploads deb packages                                                                                        |
| `pom-release-published.yml`             | Publishes a release pom to Maven Central                                                                                |
| `pro-extension-build-for-liquibase.yml` | Builds and tests Pro extensions specifically for Liquibase                                                              |
| `pro-extension-test.yml`                | Same as OS job, but with additional Pro-only vars such as License Key                                                   |
| `publish-for-liquibase.yml`             | Publishes extensions for Liquibase consumption                                                                          |
| `release-notes-aggregate.yml`           | Aggregates `## Release note` H2 blocks from Done Jira tickets in a Fix Version and renders the release notes (preview-only on dry-run, or appends to the GitHub Release body on publish) |
| `slack-notification.yml`                | Sends notifications to Slack when tests fail                                                                            |
| `sonar-scan.yml`                        | Sonar code coverage scan for PRs and pushes (auto-detects context)                                                      |
| `sonar-coverage-merge.yml`              | Merges unit/integration test coverage (JaCoCo) and runs Sonar scan for liquibase/liquibase-pro                          |
| `reusable-vulnerability-scan.yml`       | Deep vulnerability scanning for Docker images and tarballs (nested JARs + Python packages)                              |
| various shell scripts                   | helper scripts for getting the draft release, signing artifacts, and uploading assets                                   |

## Vulnerability Scanning

The `reusable-vulnerability-scan.yml` workflow provides deep vulnerability scanning for Docker images and tarballs. It extracts nested JARs (Spring Boot BOOT-INF/lib) and Python packages (GraalVM) that standard scanners miss.

### Usage

**Docker Image Scanning:**
```yaml
jobs:
  vulnerability-scan:
    uses: liquibase/build-logic/.github/workflows/reusable-vulnerability-scan.yml@main
    with:
      mode: docker
      source: "liquibase/liquibase-secure:latest"
      image_name: "liquibase-secure"
      image_tag: "latest"
      fail_on_vulnerabilities: true
      upload_sarif: true
```

**Tarball Scanning:**
```yaml
jobs:
  vulnerability-scan:
    uses: liquibase/build-logic/.github/workflows/reusable-vulnerability-scan.yml@main
    with:
      mode: tarball
      source: "distribution-artifact"  # artifact name from upload-artifact
      version: "5.0.0"
      scan_scope: "python-only"
      fail_on_vulnerabilities: true
```

### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `mode` | string | yes | - | `docker` or `tarball` |
| `source` | string | yes | - | Docker image ref OR artifact name |
| `image_name` | string | no | `''` | Image name for reporting (docker mode) |
| `image_tag` | string | no | `''` | Image tag for reporting (docker mode) |
| `version` | string | no | `''` | Version for reporting (tarball mode) |
| `scan_scope` | string | no | `full` | `full` or `python-only` |
| `fail_on_vulnerabilities` | boolean | no | `true` | Fail on HIGH/CRITICAL |
| `upload_sarif` | boolean | no | `false` | Upload to GitHub Security tab |
| `sarif_category` | string | no | `vulnerability-scan` | SARIF category |
| `generate_sbom` | boolean | no | `true` | Generate SBOM (docker only) |
| `vex_paths` | string | no | `pkg` | With `vex_enabled`: the liquibase/vex-repo folders whose documents are applied, separated by spaces or new lines, each `pkg` or under it. A product whose statements must not mix with Secure's sets its own folder (the Enterprise DMC scans use `pkg/oci/liquibase-enterprise-dmc`); it cannot be combined with `run_osv` or `dispatch_new_cves`, which read Secure's assessments directly. |
| `build_logic_ref` | string | no | `master` | build-logic branch/tag |

### Outputs

| Output | Description |
|--------|-------------|
| `total_vulnerabilities` | Total HIGH/CRITICAL count |
| `surface_vulnerabilities` | Surface scan count (docker only) |
| `deep_vulnerabilities` | Deep scan count |
| `grype_vulnerabilities` | Grype scan count (docker only) |
| `scan_status` | `pass` or `fail` |

### Suppressing False Positives

Two suppression mechanisms exist, applied independently by the reusable
vulnerability-scan workflow:

| Mechanism | Where it lives | Who uses it | Why |
|-----------|----------------|-------------|-----|
| **VEX** (`vex/assessments.yaml`) | `liquibase/liquibase-pro` | `liquibase-secure` scans (`vex_enabled: true`) | Cross-scanner (Trivy + Grype + OSV), per-package, structured justifications. Single source of truth for the secure product. |
| **VEX, one product's folder** (`vex_paths`) | `liquibase/vex-repo`, generated from `Datical/datical-service` `vex/assessments.yaml` | Liquibase Enterprise DMC scans (`vex_enabled: true`, `vex_paths: pkg/oci/liquibase-enterprise-dmc`) | Applies only the DMC image's statements, scoped to the image, so Secure's package-wide assessments never hide a DMC finding (TECHOPS-1445). Trivy and Grype only. |
| **`.trivyignore`** | Calling repo (default path `docker/.trivyignore`) | Community / OSS Docker scans (TECHOPS-432) | Community workflows cannot reach `liquibase-pro/vex/assessments.yaml` (TECHOPS-408 forbids `dispatch_new_cves`). `.trivyignore` is the documented carve-out for these scans only. |

The reusable workflow fetches the caller's `.trivyignore` via `gh api
contents/`; missing file is a silent no-op (behavior identical to no input set).

**Caller usage:**

```yaml
uses: liquibase/build-logic/.github/workflows/reusable-vulnerability-scan.yml@main
with:
  trivyignore_path: docker/.trivyignore   # default — override or set to '' to disable
```

**File format & conventions** (enforced by review, not CI):

- Plain Trivy-native syntax (one CVE per line, `#` comments, `exp:YYYY-MM-DD` for expiry — Trivy auto-skips expired entries).
- EVERY entry MUST be preceded by a `# reason:` comment block explaining the suppression.
- Prefer a `review-date` (≤ 6 months) over no expiry.
- For `liquibase-secure`, use VEX. `.trivyignore` is **community-only**.

**When to use which:**

- Multi-scanner suppression needed → VEX (Trivy + Grype + OSV).
- Single-scanner Trivy false positive on a community/OSS image → `.trivyignore`.
- Pro-secure callers MUST NOT define `.trivyignore` unless explicitly waived; VEX is the canonical path.

The standalone `build-logic/.trivyignore` file at this repo root is a legacy
copy-pattern artifact and is NOT applied by any current workflow. Cleanup is
tracked separately.

### Scripts

Scripts in `scripts/vulnerability-scanning/` can be used directly:

| Script | Description |
|--------|-------------|
| `extract-nested-deps.sh` | Extract nested JARs and Python packages |
| `analyze-scan-results.sh` | Combine Trivy/Grype results |
| `convert-scan-results.sh` | Convert JSON to SARIF |
| `create-enhanced-report.sh` | Generate detailed markdown report |
| `append-github-summary.sh` | Append to GitHub Actions summary |
| `save-grype-results.sh` | Normalize Grype output filenames |

**Direct script usage:**
```bash
# Docker mode - extract nested deps
build-logic/scripts/vulnerability-scanning/extract-nested-deps.sh \
  --mode=docker \
  --source="my-image:tag" \
  --scope=full

# Tarball mode - extract Python only
build-logic/scripts/vulnerability-scanning/extract-nested-deps.sh \
  --mode=tarball \
  --source="./path/to/tarball.tar.gz" \
  --scope=python-only
```

## Jira: Advance ticket to Ready for Test

`jira-advance-to-ready-for-test.yml` ([TECHOPS-1875](https://datical.atlassian.net/browse/TECHOPS-1875)) is the forward half of `jira-bounce-to-development.yml`. A ticket of `project_keys` (default `NTT`) moves from Code Review to Ready for Test, assigned to its Tester, once every open PR naming it in `repositories` (required, a comma-separated list of the caller owner's repositories) is approved (`reviewDecision == APPROVED`, or at least one approval where the base branch requires no review; no changes requested), green (every check the base branch's rulesets require before a merge has reported on the head commit, as a check run or a commit status, or at least one check run when none is required; every check run and commit status success, neutral or skipped; no workflow still running. Until then the PR waits with "CI has not reported on this commit yet": neither a status that posts on every head, such as mergefreeze, nor the callers' own events check run stands in for a required check. On a base with no required check, such as a stacked PR's, one check run of any kind is enough, the events one included, so the ticket can move before the rest of a new push's CI starts; a later failure is reported. The rules are read with `GET /repos/{owner}/{repo}/rules/branches/{branch}`, which needs only the token's metadata access; classic branch protection is not read. A repository in `repositories` with no CI at all never moves a ticket) and conflict-free. Otherwise one status comment on the ticket says why, edited in place. A ticket in Ready for Test that stops passing (a failing check, a lost approval, a conflict, a draft, or new commits, also before their CI starts: a PR head liquibot has not named in its move, status or regression comment) gets one comment per state and is never moved back; when a person moved it, its status comment is rewritten to say it is in Ready for Test. `dry_run` (default `true`) comments and never transitions or assigns.

- Events: `workflow_run`, `schedule`, `workflow_dispatch` (optional `ticket`, from the caller's default branch only). PR events reach it through a permission-less trigger workflow in the caller whose completion fires `workflow_run`, so the job never runs with a pull-request OIDC subject. No checkout.
- Vault: `docs-agent-jira` (liquibot) and `github-app-liquibase`, through the caller roles; the installation token covers `repositories` with read access to pull requests, checks and statuses.
- Callers: liquibase-platform (with the hourly sweep of Code Review and Ready for Test tickets) and liquibase-pro. `project_keys` takes Jira project keys only (a letter, then letters, digits or `_`). Tests: `node --test scripts/jira-ready-for-test/tests/*.test.mjs`.

## Release Notes Aggregation

The `release-notes-aggregate.yml` workflow walks every Done Jira ticket in a Fix Version, extracts the `## Release note` H2 block from each ticket's description, and renders a paste-ready markdown release notes block plus a seven-bucket completeness report. Logic lives in `scripts/release-notes/` (Python CLI, stdlib only, 70 pytest tests). Per [TECHOPS-498](https://datical.atlassian.net/browse/TECHOPS-498).

Today's callers: [`liquibase/liquibase`](https://github.com/liquibase/liquibase/blob/main/.github/workflows/release-notes-aggregate.yml) (Community), [`liquibase/liquibase-pro`](https://github.com/liquibase/liquibase-pro/blob/main/.github/workflows/release-notes-aggregate.yml) (Secure). Future repos (NTT, Platform, MCP) adopt by pasting the ~85-line caller and swapping the product prefix.

### Operating modes

| Mode | Trigger | Output | Use case |
|------|---------|--------|----------|
| **Dry-run preview** | `workflow_dispatch` with `dry_run=true` (default) | Step summary + downloadable `release-notes` artifact | Release manager previews before publishing. GitHub Release body untouched. |
| **Publish** | `release: [published]` auto-trigger, **or** manual dispatch with `dry_run=false` + `release_tag` | Step summary + artifact + appended to the GitHub Release body | Production. Existing Release Drafter content is preserved with a `---` separator. |

### Usage

**Manual preview (recommended starting point):**

```yaml
jobs:
  aggregate:
    uses: liquibase/build-logic/.github/workflows/release-notes-aggregate.yml@main
    with:
      version: "Community 5.0.4"   # or Secure / Platform / MCP X.Y.Z
      dry_run: true
    secrets: inherit
```

**Auto-fire on release publish (publishes to release body):**

```yaml
on:
  release:
    types: [published]

jobs:
  derive:
    runs-on: ubuntu-latest
    outputs:
      version: ${{ steps.compute.outputs.version }}
    steps:
      - id: compute
        env:
          EVENT_TAG: ${{ github.event.release.tag_name }}
        run: |
          stripped="${EVENT_TAG#v}"
          echo "version=Community ${stripped}" >> "$GITHUB_OUTPUT"

  aggregate:
    needs: derive
    uses: liquibase/build-logic/.github/workflows/release-notes-aggregate.yml@main
    with:
      version: ${{ needs.derive.outputs.version }}
      dry_run: false
      release_tag: ${{ github.event.release.tag_name }}
    secrets: inherit
```

Swap `Community` for `Secure`, `Platform`, or `MCP Changelog` when adopting in another product repo.

### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | string | yes | - | Jira Fix Version name (e.g. `Community 5.0.4`, `Secure 5.2.0`, `Platform 1.0.0`, `MCP Changelog 1.0.0`) |
| `dry_run` | boolean | no | `true` | If `true`: preview only in step summary + artifact, GitHub Release body untouched. If `false`: also append notes to the release body (requires `release_tag`). |
| `release_tag` | string | no | `""` | GitHub Release tag to update when `dry_run=false` (e.g. `v5.0.4`). Required when publishing, ignored on dry runs. |
| `build_logic_ref` | string | no | `main` | Ref of `liquibase/build-logic` to check out for the script. Pin to a tag in production callers for stable behaviour. |

### Auth

Same OIDC pattern as every other `jira-*` workflow in this repo: GitHub OIDC token → assumes `vault-grouped-jira-automation[-N]` (ARN composed from the org secret `VAULT_AWS_ACCOUNT_ID`, see [Vault secrets](#-vault-secrets)) → pulls `/vault/grouped/jira-automation` → sets `JIRA_USER` + `JIRA_API_TOKEN`. Callers just say `secrets: inherit`.

### Convention dependency

The aggregator reads `## Release note` H2 blocks from each ticket's description. Engineers fill that in per the convention from [TECHOPS-479](https://datical.atlassian.net/browse/TECHOPS-479). Tickets without an H2 are flagged in the completeness report (not silently dropped). The `skipReleaseNotes` label from [TECHOPS-478](https://datical.atlassian.net/browse/TECHOPS-478) is honoured as an opt-out.

### Completeness invariant

Every run prints a seven-bucket report; the three mutually-exclusive count buckets satisfy `with_note + skipped + flagged == total_done`. The script asserts this in code and the report renderer fails loudly if it doesn't hold.

### Security

Every user-controllable input (`inputs.version`, `inputs.release_tag`, event payload fields) is consumed via env vars in `run:` blocks. Never interpolated directly into shell. Follows the [GitHub workflow-injection guide](https://github.blog/security/vulnerability-research/how-to-catch-github-actions-workflow-injections-before-attackers-do/).

## Jira: tickets in Ready to Merge

`jira-ready-to-merge-tickets.yml` ([TECHOPS-1872](https://datical.atlassian.net/browse/TECHOPS-1872)) reads, as the liquibot account, the tickets of one project in Ready to Merge and returns them as the `tickets` output (fields in the file's header). It never writes to Jira. liquibase-platform's `ready-to-merge-reminder.yml` calls it for NTT and posts the daily reminder; the rules live there.

Callers pass `project_key` (required: the status is shared by several projects) and the secrets `VAULT_AWS_ACCOUNT_ID` and `VAULT_GROUPED_DOCS_AGENT_JIRA_BUILD_LOGIC_ROLE_ARN`. The vault trusts this file (from build-logic `main`) only for callers listed in `docs-agent-jira`'s caller shards (liquibase-infrastructure `vault-manager/grouped-secrets.json`), so a new caller needs an entry there first. The shard admits the caller from any branch; the workflow itself refuses any caller ref but `main`, and refuses a caller whose default branch is not `main`.

## Requirements

### pom.xml

The pom must meet all the requirements from sonatype: https://central.sonatype.org/publish/requirements/#a-complete-example-pom

#### Jacoco

Jacoco must be configured and exporting test results.

```xml
<plugin>
    <groupId>org.jacoco</groupId>
    <artifactId>jacoco-maven-plugin</artifactId>
    <version>0.8.8</version>
    <configuration>
        <fileSets>
            <fileSet>
                <directory>target</directory>
                <includes>
                    <include>**/jacoco.exec</include>
                </includes>
            </fileSet>
        </fileSets>
    </configuration>
</plugin>
```

#### Surefire

All unit tests must run and pass with `surefire:test`. If any test require additional setup, such as docker, they will need to run separately from the reusable build logic.

```xml
<plugin>
    <artifactId>maven-surefire-plugin</artifactId>
    <version>2.22.2</version>
    <configuration>
        <redirectTestOutputToFile>true</redirectTestOutputToFile>
        <reportFormat>plain</reportFormat>
    </configuration>
</plugin>
```

#### Artifacts

The following artifacts must be created `mvn clean package`. If the javadoc and sources should not be public, please copy the contents of the readme for those files. This is based on the recommendation from sonatype: https://central.sonatype.org/publish/requirements/#supply-javadoc-and-sources.

- {artifactId}-{version}.jar
- {artifactId}-{version}.pom
- {artifactId}-{version}-javadoc.jar
- {artifactId}-{version}-sources.jar

```xml
<plugin>
    <groupId>com.coderplus.maven.plugins</groupId>
    <artifactId>copy-rename-maven-plugin</artifactId>
    <version>1.0</version>
    <executions>
        <execution>
            <id>copy</id>
            <phase>package</phase>
            <goals>
                <goal>copy</goal>
            </goals>
            <configuration>
                <fileSets>
                    <fileSet>
                        <sourceFile>${project.basedir}/pom.xml</sourceFile>
                        <destinationFile>${project.basedir}/target/${project.artifactId}-${project.version}.pom</destinationFile>
                    </fileSet>
                    <fileSet>
                        <sourceFile>${project.basedir}/README.md</sourceFile>
                        <destinationFile>${project.basedir}/target/${project.artifactId}-${project.version}-javadoc.jar</destinationFile>
                    </fileSet>
                    <fileSet>
                        <sourceFile>${project.basedir}/README.md</sourceFile>
                        <destinationFile>${project.basedir}/target/${project.artifactId}-${project.version}-sources.jar</destinationFile>
                    </fileSet>
                </fileSets>
            </configuration>
        </execution>
    </executions>
</plugin>
```

#### Maven release

The Maven release plugin must be configured to allow extensions update `pom.xml` versions:

```xml
<build>
    <plugins>
        <plugin>
            <groupId>org.apache.maven.plugins</groupId>
            <artifactId>maven-release-plugin</artifactId>
            <version>${maven-release-plugin.version}</version>
            <configuration>
                <scmCommentPrefix>[Version Bumped to ${project.version}]</scmCommentPrefix>
            </configuration>
        </plugin>
    </plugins>
</build>
```

### Version Bumping after Release

When releasing extensions, a Pull Request is automatically created to update the version in the `pom.xml` files instead of directly committing to the main branch. This approach provides the following benefits:

1. Improved security by requiring reviews before version changes are merged
2. Better traceability of version bumps through the PR history
3. Opportunity for validation before finalizing the version change

The PR creation is handled by the `extension-release-prepare.yml` workflow:

```yml
- name: Create Pull Request for version bump
  uses: peter-evans/create-pull-request@v7.0.8
  with:
    token: ${{ secrets.GITHUB_TOKEN }}
    commit-message: "chore: update version after release"
    title: "Version bump after release"
    body: |
      This PR updates the POM version after a release.

      Automated changes by GitHub Actions.
    branch: version-bump-after-release
    delete-branch: true
```

These version bump PRs are automatically merged through a nightly scheduled workflow (`auto_merge_release_prs.yml`) in the `liquibase-infrastructure` repository. This workflow:

1. Runs on a daily schedule (midnight UTC) or can be triggered manually
2. Identifies all repositories with the `extension` topic
3. Finds open PRs with the exact title "Version bump after release"
4. Merges these PRs using the squash strategy

This automation ensures that version bumps are consistently applied across all extension repositories without requiring manual intervention, while still maintaining the security benefits of the PR-based approach.

## Liquibase Test Harness

| Workflow         | Description                                            |
| ---------------- | ------------------------------------------------------ |
| `lth-docker.yml` | Runs Liquibase Test Harness against a docker container |

### Docker Databases

#### Requirements

- Docker Compose file must be located in `src/test/resources/docker-compose.yml`

## Liquibase test (unit & integration tests) + Sonar

The `sonar-coverage-merge.yml` reusable workflow merges unit and integration test JaCoCo coverage reports and delivers the aggregated report to SonarCloud. It downloads pre-generated coverage artifacts (`liquibase-jacoco-test-results` for unit tests, `liquibase-integration-jacoco-test-results-*` for integration tests), merges them using the JaCoCo CLI, and runs the Sonar scan.

This workflow supports both PR and branch scans, and is used by `liquibase` and `liquibase-pro`.

### Configuration

The project has to be configured with the following Maven plugins:

- [Maven Surefire Plugin](https://maven.apache.org/surefire/maven-surefire-plugin): Runs unit tests
- [Maven Failsafe Plugin](https://maven.apache.org/surefire/maven-failsafe-plugin/): Runs integration tests
- [Jacoco Plugin](https://www.eclemma.org/jacoco/trunk/doc/maven.html): Generates test reports and it also agreggates and merges all of them into a single report

For Maven multimodule projects it is recommended to follow this pattern from SonarSource where there is a specific module to leave the aggregated report:

- [Multi-module Apache Maven example](https://github.com/SonarSource/sonar-scanning-examples/blob/master/sonarqube-scanner-maven/maven-multimodule/README.md)

In the following example we demonstrate how `liquibase-pro` works:

![](./doc/img/coverage-module.png)

#### Parent pom.xml

All modules need to specify where the final report will be generated setting the `sonar.coverage.jacoco.xmlReportPaths` property. In the parent pom there are 3 profiles to control which tests are executed and the required plugins are configured.

```xml
    <properties>
        <maven-failsafe-plugin.version>3.0.0-M7</maven-failsafe-plugin.version>
        <jacoco-maven-plugin.version>0.8.5</jacoco-maven-plugin.version>
        <maven-surefire-plugin.version>3.0.0-M7</maven-surefire-plugin.version>
        <code.coverage.project.folder>${basedir}/../</code.coverage.project.folder>
        <code.coverage.overall.data.folder>${basedir}/target/</code.coverage.overall.data.folder>
        <skip.integration.tests>true</skip.integration.tests>
        <skip.unit.tests>true</skip.unit.tests>
        <itCoverageAgent></itCoverageAgent>
        <sonar.coverage.jacoco.xmlReportPaths>liquibase-pro-coverage/target/site/jacoco-aggregate/jacoco.xml</sonar.coverage.jacoco.xmlReportPaths>
    </properties>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <version>${maven-surefire-plugin.version}</version>
                <configuration>
                    <skipTests>${skip.unit.tests}</skipTests>
                    <excludes>
                        <exclude>liquibase-pro-integration-tests/**/*IntegrationTest.java</exclude>
                    </excludes>
                    <forkCount>1</forkCount>
                </configuration>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-failsafe-plugin</artifactId>
                <version>${maven-failsafe-plugin.version}</version>
                <executions>
                    <execution>
                        <id>integration-tests</id>
                        <goals>
                            <goal>integration-test</goal>
                        <goal>verify</goal>
                        </goals>
                        <configuration>
                            <skipTests>${skip.integration.tests}</skipTests>
                            <includes>
                                <include>**/*IntegrationTest.java</include>
                            </includes>
                            <reuseForks>true</reuseForks>
                            <argLine>${itCoverageAgent}</argLine>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
            <plugin>
                <groupId>org.jacoco</groupId>
                <artifactId>jacoco-maven-plugin</artifactId>
                <version>${jacoco-maven-plugin.version}</version>
                <executions>
                    <execution>
                        <id>prepare-unit-tests</id>
                        <goals>
                            <goal>prepare-agent</goal>
                        </goals>
                    </execution>
                    <!-- prepare agent before integration tests -->
                    <execution>
                        <id>prepare-agent</id>
                        <goals>
                            <goal>prepare-agent</goal>
                        </goals>
                        <phase>pre-integration-test</phase>
                        <configuration>
                            <propertyName>itCoverageAgent</propertyName>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
            <plugin>
                <groupId>org.sonarsource.scanner.maven</groupId>
                <artifactId>sonar-maven-plugin</artifactId>
                <version>3.9.1.2184</version>
                <executions>
                    <execution>
                        <id>sonar</id>
                        <goals>
                            <goal>sonar</goal>
                        </goals>
                    </execution>
                </executions>
            </plugin>
        </plugins>
    </build>
```

```xml
    <profile>
        <id>unit</id>
        <properties>
            <skip.integration.tests>true</skip.integration.tests>
            <skip.unit.tests>false</skip.unit.tests>
        </properties>
    </profile>
    <profile>
        <id>integration-test</id>
        <properties>
            <skip.integration.tests>false</skip.integration.tests>
            <skip.unit.tests>true</skip.unit.tests>
        </properties>
    </profile>
    <profile>
        <id>testAll</id>
        <properties>
            <skip.integration.tests>false</skip.integration.tests>
            <skip.unit.tests>false</skip.unit.tests>
        </properties>
    </profile>
```

#### modules with integration tests (pom.xml)

`maven-surefire-plugin` had to be added here because `liquibase-pro` integration tests are not following the `*ITest.java` or `*IntegrationTest.java` naming for integration tests.

```xml
    <properties>
        <sonar.coverage.jacoco.xmlReportPaths>${project.basedir}/../liquibase-pro-coverage/target/site/jacoco-aggregate/jacoco.xml</sonar.coverage.jacoco.xmlReportPaths>
    </properties>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <configuration>
                    <skipTests>${skip.integration.tests}</skipTests>
                    <forkCount>1</forkCount>
                </configuration>
            </plugin>
        </plugins>
    </build>
```

#### Modules without integration tests (pom.xml)

```xml
    <properties>
        <sonar.coverage.jacoco.xmlReportPaths>${project.basedir}/../liquibase-pro-coverage/target/site/jacoco-aggregate/jacoco.xml</sonar.coverage.jacoco.xmlReportPaths>
    </properties>
```

#### Coverage module (pom.xml)

Here the modules we want to generate and aggregate test reports must be specified as `dependencies`.

```xml
    <properties>
        <sonar.coverage.jacoco.xmlReportPaths>target/site/jacoco-aggregate/jacoco.xml</sonar.coverage.jacoco.xmlReportPaths>
        <code.coverage.project.folder>${basedir}/../</code.coverage.project.folder>
        <code.coverage.overall.data.folder>${basedir}/target/</code.coverage.overall.data.folder>
        <sonar.skip>true</sonar.skip>
        <maven.deploy.skip>true</maven.deploy.skip>
    </properties>

    <dependencies>
        <dependency>
            <groupId>${project.groupId}</groupId>
            <artifactId>liquibase-commercial</artifactId>
            <version>${project.version}</version>
        </dependency>
            <dependency>
            <groupId>${project.groupId}</groupId>
            <artifactId>liquibase-commercial-integration-tests</artifactId>
            <version>${project.version}</version>
        </dependency>
    </dependencies>

    <build>
      <plugins>
        <plugin>
          <groupId>org.apache.maven.plugins</groupId>
          <artifactId>maven-surefire-plugin</artifactId>
          <configuration>
            <argLine>${argLine} -Xms256m -Xmx2048m</argLine>
            <forkCount>1</forkCount>
            <runOrder>random</runOrder>
          </configuration>
        </plugin>

        <plugin>
          <groupId>org.jacoco</groupId>
          <artifactId>jacoco-maven-plugin</artifactId>
          <executions>
            <execution>
              <id>report-aggregate</id>
              <phase>verify</phase>
              <goals>
                <goal>report-aggregate</goal>
              </goals>
            </execution>

            <execution>
              <id>merge-results</id>
              <phase>verify</phase>
              <goals>
                <goal>merge</goal>
              </goals>
              <configuration>
                <fileSets>
                  <fileSet>
                    <directory>${code.coverage.project.folder}</directory>
                    <includes>
                      <include>**/target/jacoco.exec</include>
                    </includes>
                  </fileSet>
                </fileSets>
                <destFile>${code.coverage.overall.data.folder}/aggregate.exec</destFile>
              </configuration>
            </execution>
          </executions>
        </plugin>
      </plugins>
    </build>
```

### Releasing a new version of build-logic

When you want to release new version of `build-logic`, it is important to update all the occurrences of previous version eg: `main` with the new version eg : `main` in all the files. As, the code for the new version internally refers to the old version.


## 🔑 GitHub Tokens Strategy

Secure authentication and authorization are critical aspects of our CI/CD workflow. We employ different token types for various scenarios to optimize security and minimize GitHub API rate limit issues.

### 🔒 Default GITHUB_TOKEN

GitHub automatically provides a `GITHUB_TOKEN` secret that's available during workflow runs. This is a short-lived token that expires when the job completes.

#### When to use:

- For single-repository operations
- When no cross-repository access is needed
- For most common GitHub API operations within the same repository

#### Security benefits:

- Automatically rotated for each job
- Limited to the repository where the workflow runs
- [Permissions can be explicitly scoped](https://docs.github.com/en/actions/security-for-github-actions/security-guides/automatic-token-authentication) using the `permissions` key

```yml
permissions:
  id-token: write
  contents: write
  pull-requests: write
```

#### Example:

```yml
- name: Create Pull Request for version bump
  uses: peter-evans/create-pull-request@v7.0.8
  with:
    token: ${{ secrets.GITHUB_TOKEN }}
    commit-message: "chore: update version after release"
    title: "Version bump after release"
```

### 🔐 GitHub App Tokens

For operations that require cross-repository access or elevated permissions without using personal credentials, we use GitHub App tokens.

#### When to use:

- For cross-repository operations (cloning, checking out)
- When you need specific permissions across multiple repositories
- For operations that would exceed rate limits with `GITHUB_TOKEN`

#### Security benefits:

- Fine-grained permissions control
- No personal credentials involved
- Short-lived by default (can be configured)
- [Auditable through GitHub App activity](https://github.com/enterprises/liquibase/settings/audit-log?q=action%3Aoauth_application.generate_client_secret++). (Search filter: `action:oauth_application`)

#### Example:

```yml
- name: Get GitHub App token
  id: get-token
  uses: actions/create-github-app-token@v2
  with:
    app-id: ${{ env.LIQUIBASE_GITHUB_APP_ID }}
    private-key: ${{ env.LIQUIBASE_GITHUB_APP_PRIVATE_KEY }}
    owner: ${{ github.repository_owner }}
    permission-contents: read
    permission-packages: write

- name: Checkout code
  uses: actions/checkout@v4
  with:
    repository: ${{ inputs.repository }}
    token: ${{ steps.get-token.outputs.token }}
```

### 🪪 Personal Access Tokens (PATs)

While we minimize their use, PATs are sometimes necessary for specific scenarios where GitHub Apps or GITHUB_TOKEN aren't sufficient.

#### When to use:

- When GitHub App tokens cannot provide the necessary access
- For GitHub Package Manager (`GPM`) cross-repository access
- For legacy integrations that don't support other authentication methods

#### Security considerations:

- Store as encrypted repository secrets
- Use fine-grained PATs with minimum required scopes (`GPM` cross-repo deploys requires classic `PAT`)
- Regularly rotate tokens
- Consider using organization-level PATs instead of personal tokens

#### Example for GPM access:

```yml
- name: Maven settings with GPM access
  uses: whelk-io/maven-settings-xml-action@v22
  with:
    repositories: |
      [
        {
          "id": "github",
          "url": "https://maven.pkg.github.com/liquibase/*",
          "releases": {
            "enabled": "true"
          },
          "snapshots": {
            "enabled": "true"
          }
        }
      ]
    servers: |
      [
        {
          "id": "github",
          "username": "${{ github.actor }}",
          "password": "${{ env.LIQUIBOT_PAT_GPM_ACCESS }}"
        }
      ]
```

### 🛡️ Token Selection Strategy

Our approach to selecting tokens follows these principles:

1. **Default to GITHUB_TOKEN** when possible for its security and simplicity
2. **Use GitHub App tokens** for cross-repository operations
3. **Limit PAT usage** to only specialized cases where other token types don't suffice
4. **Scope permissions** explicitly for all token types
5. **Separate tokens** for different types of operations (deployment vs. reading)

This strategy helps us maintain security while ensuring our CI/CD workflows operate smoothly with appropriate permissions.

## Unified Extension Automated Release (OSS & Commercial)

The `extension-automated-release.yml` workflow is a unified release automation for both OSS and commercial/secure Liquibase extensions. It automatically publishes extensions to Maven Central.

**Supports:**
- **OSS Extensions:** BigQuery, Cache, Cassandra, CosmosDB, DB2i, FileChangelog, NoChangeLock, HanaDB, MaxDB, Modify Column, MSSQL, Oracle, PostgreSQL, Redshift, SQLFire, Teradata, Vertica, YugabyteDB, Hibernate, Parent POM
- **Commercial Extensions:** BigQuery, Databricks, MongoDB, Azure, AWS

### Triggering the Workflow

The workflow is called from orchestrator workflows in different repositories:

**For OSS Extensions** (liquibase repository):
```yml
name: Release Extensions
on:
  workflow_dispatch:
    inputs:
      version:
        description: 'Liquibase Version'
        required: true

jobs:
  automated-os-extensions-release:
    uses: liquibase/build-logic/.github/workflows/extension-automated-release.yml@main
    secrets: inherit
    with:
      version: ${{ inputs.version }}
      # Uses default OSS extension list
```

**For Commercial/Secure Extensions** (liquibase-pro repository):
```yml
name: Release Secure Extensions
on:
  workflow_dispatch:
    inputs:
      version:
        description: 'Liquibase Secure Version (e.g., 5.0.0, 5.0.1)'
        required: true

jobs:
  automated-secure-extensions-release:
    uses: liquibase/build-logic/.github/workflows/extension-automated-release.yml@main
    secrets: inherit
    with:
      version: ${{ inputs.version }}
      repositories: '["liquibase-commercial-bigquery","liquibase-commercial-databricks","liquibase-commercial-mongodb","liquibase-azure-extension","liquibase-aws-extension"]'
```

**To manually trigger a release:**

**For OSS Extensions:**
1. Navigate to the `liquibase` repository on GitHub
2. Go to **Actions** → **Release Extensions**
3. Click **Run workflow**
4. Enter the version number (e.g., `4.26.0`)
5. Click **Run workflow** to start

**For Commercial Extensions:**
1. Navigate to the `liquibase-pro` repository on GitHub
2. Go to **Actions** → **Release Secure Extensions**
3. Click **Run workflow**
4. Enter the version number (e.g., `4.26.0`)
5. Click **Run workflow** to start

### Workflow Inputs

- **version** (required): Version to release in semantic versioning format (e.g., `4.26.0`, `4.26.1`)
- **repositories** (optional): JSON array of repository names to release
  - Default: `["liquibase-bigquery", "liquibase-databricks", "liquibase-mongodb", "liquibase-azure", "liquibase-aws"]`
  - Can be customized to release specific extensions only

### Workflow Jobs

The workflow executes the following jobs in sequence:

#### 1. **check-security-vulnerabilities**
- Runs in parallel across all specified extension repositories
- Checks for open Dependabot security alerts using GitHub API
- Fails if any open security vulnerabilities are found
- Uses matrix strategy with `fail-fast: false` to check all repositories

**Log Messages:**
- INFO: "Checking repository: {repository}"
- INFO: "Security vulnerabilities for {repository} are addressed."
- ERROR: "Security vulnerabilities for {repository} are not addressed."

#### 2. **run-extensions-dependabot**
- Depends on: `check-security-vulnerabilities`
- Installs and runs Dependabot CLI on each extension repository
- Updates Maven dependencies automatically
- Runs in parallel across all repositories

#### 3. **update-pom**
- Depends on: `check-security-vulnerabilities`
- Updates extension versions to next SNAPSHOT
- Updates `liquibase.version` property in pom.xml
- Commits and pushes changes if modified
- Configures Maven settings for both `liquibase` and `liquibase-pro` repositories

**Important:** Maven settings include access to both OSS and Pro packages for commercial extension dependencies.

#### 4. **release-draft-releases**
- Depends on: `update-pom`
- Waits 180 seconds for artifacts to be available
- Finds draft releases containing the specified version
- Publishes draft releases (sets `draft: false`)
- Tracks published releases

#### 5. **publish-to-central-portal**
- Depends on: `release-draft-releases`
- Waits 120 seconds for releases to be fully available
- Downloads artifacts from published GitHub releases (jar, pom, asc, md5, sha1)
- Creates Maven repository layout bundles
- Uploads to Sonatype Central Portal with **AUTOMATIC** publishing
- Publishes to Maven Central (same as OSS extensions)

**Artifact Types Downloaded:**
- `.jar` - Extension JAR file
- `.pom` - Maven POM file
- `.asc` - GPG signatures (code signing)
- `.md5` and `.sha1` - Checksums

### Requirements

#### Repository Structure

Each commercial extension repository must:

1. Have a LICENSE file (LICENSE, LICENSE.md, or LICENSE.txt) in the root
2. Include FSL license headers in Java source files
3. Follow Maven project structure with pom.xml
4. Have draft releases ready with signed artifacts

#### Secrets Required

The following vault keys are read, each from its own grouped secret (`/vault/grouped/github-app-liquibase`, `liquibot-github-pat`, `sonatype`):

- `LIQUIBASE_GITHUB_APP_ID` - GitHub App ID for repository access
- `LIQUIBASE_GITHUB_APP_PRIVATE_KEY` - GitHub App private key
- `LIQUIBOT_PAT_GPM_ACCESS` - GitHub PAT for Maven Package access
- `SONATYPE_USERNAME` - Sonatype Central Portal user token, name half
- `SONATYPE_TOKEN` - Sonatype Central Portal user token, secret half

The Sonatype pair is a Central Portal *user token* held by a TechOps service account, not a person's login. Rotation is a vault-only change because workflows read the values at run time; ask DevOps to rotate.

#### Permissions

The workflow requires:
- `contents: write` - For releasing and updating repositories
- `security-events: read` - For checking Dependabot alerts
- `packages: write` - For Maven package operations
- `id-token: write` - For OIDC authentication with AWS

### Troubleshooting

#### Common Issues

**Issue: Security vulnerabilities not addressed**
- **Cause**: Open Dependabot alerts in repository
- **Solution**: Review and fix Dependabot alerts before releasing
- **Check**: GitHub repository → Security → Dependabot alerts

**Issue: No artifacts found in release**
- **Cause**: Draft release doesn't contain artifacts for the specified version
- **Solution**: Ensure draft release is created with proper version tag
- **Check**: GitHub repository → Releases → Draft releases

**Issue: Maven Central upload failed**
- **Cause**: Invalid credentials or artifact bundle structure. An HTTP 401 usually means the Sonatype user token expired or was revoked
- **Solution**: Verify SONATYPE_USERNAME and SONATYPE_TOKEN in vault; ask DevOps to rotate the token
- **Check**: Sonatype Central Portal deployment logs

**Issue: POM update failed**
- **Cause**: Maven settings not configured or missing dependencies
- **Solution**: Verify both liquibase and liquibase-pro repository access
- **Check**: Ensure LIQUIBOT_PAT_GPM_ACCESS is valid

### Release Process Flow

```mermaid
graph TB
    A[Manual Trigger from liquibase or liquibase-pro] --> B[Check Security Vulnerabilities]
    B --> C{All Extensions Clean?}
    C -->|No| D[Fail Workflow]
    C -->|Yes| E[Run Dependabot]
    E --> F[Update POMs]
    F --> G[Release Draft Releases]
    G --> H[Wait for Artifacts]
    H --> I[Download Artifacts]
    I --> J[Create Maven Bundles]
    J --> K[Upload to Central Portal]
    K --> L[Publish to Maven Central]
    L --> M[Archive Results]
    
    style A fill:#e1f5ff
    style L fill:#e8f5e9
```

### Success Criteria

A successful release completes when:

1. ✅ All security vulnerabilities addressed across all extensions
2. ✅ POM versions updated and committed
3. ✅ Draft releases published to GitHub
4. ✅ Artifacts uploaded to Maven Central via Sonatype Central Portal
5. ✅ Deployment IDs logged for tracking

### Monitoring

- **GitHub Actions**: View workflow runs in `liquibase` (OSS) or `liquibase-pro` (commercial) repositories
- **Maven Central**: Track deployment status at https://central.sonatype.com/publishing/deployments
- **Artifacts**: Published extensions artifact uploaded with deployment IDs
- **Logs**: All jobs log INFO/WARNING/ERROR messages for easy debugging
