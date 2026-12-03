import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  join,
} from "node:path";
import { promisify } from "node:util";

import {
  describe,
  expect,
  it,
} from "bun:test";

import {
  C6_SOURCE_V4_BOUNDED_CAPTURE_BRIDGE_PATH,
  C6_SOURCE_V4_BOUNDED_CAPTURE_BRIDGE_SOURCE,
  verifyC6SourceV4BoundedActivationLineage,
} from "../../scripts/codex-coding-effect/c6-source-v4-bounded-activation";
import {
  buildC6SourceV4BoundedReviewBundle,
  C6_SOURCE_V4_BOUNDED_ACTIVATION_RECEIPT_PATH,
  C6_SOURCE_V4_BOUNDED_CANONICAL_SNAPSHOT_IDENTITY,
  C6_SOURCE_V4_BOUNDED_REVIEW_PATHS,
  C6_SOURCE_V4_BOUNDED_REVIEW_REQUIRED_CHECKS,
  C6_SOURCE_V4_BOUNDED_REVIEWED_PATHS,
} from "../../scripts/codex-coding-effect/c6-source-v4-bounded-review";
import {
  parseC6SourceV4BoundedReviewPreparationCliOptions,
} from "../../scripts/prepare-codex-coding-effect-c6-source-v4-bounded-review";
import {
  parseC6SourceV4BoundedReviewProvenanceCliOptions,
  recordC6SourceV4BoundedReviewProvenance,
} from "../../scripts/record-codex-coding-effect-c6-source-v4-bounded-review-provenance";
import {
  withC6GateTemporaryRoot,
} from "../support/c6-gate-lifecycle";

const execFileAsync = promisify(execFile);
const AUTHOR = "/root";
const REVIEWER =
  "/root/c6_source_v4_bounded_review_v2";
const SNAPSHOT_ROOT = "/tmp/c6-v4-snapshot";
const REVIEWED_AT =
  "2026-07-31T03:00:00.000Z";
const gitMismatch = await observedGitMismatch();

describe("C6 source-v4 bounded review workflow", () => {
  it("parses only exact create-only preparation and recorder options", () => {
    const options = [
      `--author-task-name=${AUTHOR}`,
      "--output-root=/tmp/c6-v4-review",
      `--reviewer-agent-name=${REVIEWER}`,
      `--snapshot-root=${SNAPSHOT_ROOT}`,
    ];
    expect(
      parseC6SourceV4BoundedReviewPreparationCliOptions(
        options,
      ),
    ).toEqual({
      authorTaskName: AUTHOR,
      outputRoot: "/tmp/c6-v4-review",
      reviewerAgentName: REVIEWER,
      snapshotRoot: SNAPSHOT_ROOT,
    });
    expect(
      parseC6SourceV4BoundedReviewProvenanceCliOptions(
        options.slice(0, 3),
      ),
    ).toEqual({
      authorTaskName: AUTHOR,
      outputRoot: "/tmp/c6-v4-review",
      reviewerAgentName: REVIEWER,
    });
    expect(() =>
      parseC6SourceV4BoundedReviewPreparationCliOptions([
        ...options,
        "--replace",
      ])
    ).toThrow("unknown");
  });

  it.skipIf(gitMismatch === undefined)(
    "refuses to record review provenance with a different Git toolchain",
    async () => {
      await withC6GateTemporaryRoot("goodmemory-c6-git-mismatch-", async (root) => {
        const paths = C6_SOURCE_V4_BOUNDED_REVIEW_PATHS;
        for (const path of [paths.dispatch, paths.input, paths.request, paths.response]) {
          await writePath(root, path, await readFile(join(process.cwd(), path)));
        }
        await expect(recordC6SourceV4BoundedReviewProvenance({
          authorTaskName: AUTHOR,
          outputRoot: root,
          repositoryRoot: root,
          reviewerAgentName: REVIEWER,
        })).rejects.toThrow(gitMismatch!);
        expect((await readdir(join(root, dirname(paths.input)))).sort()).toEqual([
          "dispatch.json", "input.json", "request.json", "response.json",
        ]);
      });
    },
  );

  it.skipIf(gitMismatch !== undefined)(
    "records a rejected review as a five-file negative receipt and blocks activation (requires recorded Apple Git-155)",
    async () => {
      await withC6GateTemporaryRoot(
        "goodmemory-c6-rejected-review-",
        async (parent) => {
          const repositoryRoot =
            join(parent, "repository");
          await execFileAsync("/usr/bin/git", [
            "clone",
            "--quiet",
            "--local",
            "--no-hardlinks",
            process.cwd(),
            repositoryRoot,
          ]);
          await git(repositoryRoot, [
            "config",
            "user.email",
            "c6-review@example.invalid",
          ]);
          await git(repositoryRoot, [
            "config",
            "user.name",
            "C6 rejected review test",
          ]);
          await rm(
            join(
              repositoryRoot,
              dirname(
                C6_SOURCE_V4_BOUNDED_REVIEW_PATHS
                  .dispatch,
              ),
            ),
            {
              force: true,
              recursive: true,
            },
          );
          await rm(
            join(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_ACTIVATION_RECEIPT_PATH,
            ),
            {
              force: true,
            },
          );
          await rm(
            join(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_CAPTURE_BRIDGE_PATH,
            ),
            {
              force: true,
            },
          );
          for (
            const path of
              C6_SOURCE_V4_BOUNDED_REVIEWED_PATHS
          ) {
            const target =
              join(repositoryRoot, path);
            await mkdir(dirname(target), {
              recursive: true,
            });
            await cp(
              join(process.cwd(), path),
              target,
            );
          }
          const freezeCommitSha = await commit(
            repositoryRoot,
            "repaired freeze",
            true,
          );
          const freezeTreeSha = await gitText(
            repositoryRoot,
            ["show", "-s", "--format=%T", "HEAD"],
          );
          const reviewedSources =
            await Promise.all(
              C6_SOURCE_V4_BOUNDED_REVIEWED_PATHS
                .map(async (path) => ({
                  bytes: await readFile(
                    join(repositoryRoot, path),
                  ),
                  path,
                })),
            );
          const bundle =
            buildC6SourceV4BoundedReviewBundle({
              authorTaskName: AUTHOR,
              freezeCandidate: {
                commitSha: freezeCommitSha,
                treeSha: freezeTreeSha,
              },
              reviewedSources,
              reviewerAgentName: REVIEWER,
              snapshot:
                C6_SOURCE_V4_BOUNDED_CANONICAL_SNAPSHOT_IDENTITY,
            });
          await Promise.all([
            writePath(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_REVIEW_PATHS
                .dispatch,
              bundle.dispatchBytes,
            ),
            writePath(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_REVIEW_PATHS
                .input,
              bundle.inputBytes,
            ),
            writePath(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_REVIEW_PATHS
                .request,
              bundle.requestBytes,
            ),
            writePath(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_REVIEW_PATHS
                .response,
              rejectedResponse(bundle),
            ),
          ]);
          const recorded =
            await recordC6SourceV4BoundedReviewProvenance({
              authorTaskName: AUTHOR,
              outputRoot: repositoryRoot,
              repositoryRoot,
              reviewerAgentName: REVIEWER,
            });
          expect(recorded).toMatchObject({
            blockingFindings: [
              "[P1] integrated activation gate timed out",
            ],
            decision: "rejected",
            independentReviewAccepted: false,
            liveCaptureAuthorized: false,
            reviewReceiptStructureVerified: true,
            sourceSelectionFrozen: false,
          });
          const reviewCommitSha = await commit(
            repositoryRoot,
            "record rejected review",
          );
          await writePath(
            repositoryRoot,
            C6_SOURCE_V4_BOUNDED_CAPTURE_BRIDGE_PATH,
            C6_SOURCE_V4_BOUNDED_CAPTURE_BRIDGE_SOURCE,
          );
          const activationCommitSha = await commit(
            repositoryRoot,
            "attempt activation",
          );
          await expect(
            verifyC6SourceV4BoundedActivationLineage({
              activationCommitSha,
              authorTaskName: AUTHOR,
              freezeCommitSha,
              repositoryRoot,
              reviewCommitSha,
              reviewerAgentName: REVIEWER,
            }),
          ).rejects.toThrow(
            "review rejected the freeze",
          );
          await expect(
            readFile(join(
              repositoryRoot,
              C6_SOURCE_V4_BOUNDED_ACTIVATION_RECEIPT_PATH,
            )),
          ).rejects.toMatchObject({
            code: "ENOENT",
          });
        },
      );
    },
    30_000,
  );
});

// These are the independently recorded C6 toolchain values. Exercise the
// recorder even on a host that cannot produce the historical receipt.
async function observedGitMismatch(): Promise<string | undefined> {
  const path = "/usr/bin/git";
  const recordedSha256 = "7588ceab299393618d6f8861502ac0588d1594025f301d9a61a898215b5571d3";
  if (!existsSync(path)) return "ENOENT";
  if (await realpath(path) !== path) return "C6 Git executable path mismatch";
  if (sha256(await readFile(path)) !== recordedSha256) {
    return "C6 Git executable SHA-256 mismatch";
  }
  const { stdout } = await execFileAsync(path, ["--version"]);
  if (stdout.trim() !== "git version 2.50.1 (Apple Git-155)") {
    return "C6 Git executable version mismatch";
  }
  return undefined;
}

async function writePath(
  root: string,
  path: string,
  bytes: string | Uint8Array,
): Promise<void> {
  const target = join(root, path);
  await mkdir(dirname(target), {
    recursive: true,
  });
  await writeFile(target, bytes, {
    flag: "wx",
  });
}

function rejectedResponse(
  bundle: {
    dispatchBytes: string;
    inputBytes: string;
    requestBytes: string;
  },
): string {
  return canonicalJson({
    acceptedChecks:
      C6_SOURCE_V4_BOUNDED_REVIEW_REQUIRED_CHECKS.slice(
        0,
        6,
      ),
    artifactKind:
      "c6-source-v4-bounded-review-response",
    blockingFindings: [
      "[P1] integrated activation gate timed out",
    ],
    boundary: {
      candidateManifestFrozen: false,
      codexRunReady: false,
      liveCaptureAuthorized: false,
      sourceSelectionFrozen: false,
      status:
        "review-rejected-new-freeze-required",
    },
    decision: "rejected",
    dispatchSha256: sha256(bundle.dispatchBytes),
    inputSha256: sha256(bundle.inputBytes),
    requestSha256: sha256(bundle.requestBytes),
    reviewedAt: REVIEWED_AT,
    reviewerAgentName: REVIEWER,
    schemaVersion: 2,
  });
}

async function commit(
  root: string,
  message: string,
  allowEmpty = false,
): Promise<string> {
  await git(root, ["add", "."]);
  await git(root, [
    "commit",
    "--quiet",
    ...(allowEmpty ? ["--allow-empty"] : []),
    "-m",
    message,
  ]);
  return await gitText(
    root,
    ["rev-parse", "HEAD"],
  );
}

async function git(
  root: string,
  args: readonly string[],
): Promise<void> {
  await execFileAsync(
    "/usr/bin/git",
    ["-C", root, ...args],
  );
}

async function gitText(
  root: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync(
    "/usr/bin/git",
    ["-C", root, ...args],
  );
  return stdout.trim();
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sha256(
  value: string | Uint8Array,
): string {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}
