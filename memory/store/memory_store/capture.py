"""Capture classification and project resolution (input-classification ADR).

kind: speech | exhibit | fork_summary — resolved mechanically at capture,
where the bytes arrive. The fork marker is a stable literal; fences parse
per CommonMark run-length rules (a fence opens with N backticks, closes with
a run of >= N) so nested blocks survive; size flags for classification but
never classifies (pasted logs are legitimate large turns); speech is the
default for unclassifiable residue because artifact-as-speech corrupts one
recoverable summary while speech-as-exhibit loses the human's words outright.

Project resolution uses thatch's detectRepo chain, worktree-safe: git remote
origin -> git-common-dir basename -> directory basename. The chain also
reports the step that won, so the session registry can record HOW a project
name was resolved (project_type), not only the name itself.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

FORK_MARKER = "<chat-history-summary>"

# Below this many characters inside a fenced block, the block is treated as
# prose (inline code mentions, short snippets) — exhibit-tracking noise.
EXHIBIT_BLOCK_FLOOR = 400

# A turn this large is never speech; it must classify as something. If no
# marker or fence claims it, it defaults to speech anyway (ADR default) but
# the flag exists for telemetry on unfenced-paste residue.
LARGE_TURN_FLAG = 5000

# The voice/capture tool's title-generation template leaks into capture as user turns; the
# stable preamble is dropped at ingest.
TITLE_GEN_MARKER = "Generate a title and a git branch name for a coding agent"

# Speaker labels the capture hook prepends; classification runs on the
# content beneath the label.
_SPEAKER_LABEL_RE = re.compile(r"^\[(?:USER|HUMAN|AGENT|ASSISTANT|SYSTEM)\]\s*")


def _strip_speaker_label(content: str) -> str:
    return _SPEAKER_LABEL_RE.sub("", content, count=1)


def classify_capture(content: str) -> str:
    """Return the capture kind for a user-channel turn."""
    body = _strip_speaker_label(content)
    if FORK_MARKER in body:
        return "fork_summary"
    if body.lstrip().startswith(TITLE_GEN_MARKER):
        return "exhibit"  # tool insertion — never speech or attributed to either speaker
    if _blocked_fraction(body) > 0:
        return "exhibit"
    return "speech"


def is_title_gen_template(content: str) -> bool:
    """True for the voice/capture tool's leaked title-generation prompts: drop entirely."""
    return _strip_speaker_label(content).lstrip().startswith(TITLE_GEN_MARKER)


_FENCE_RE = re.compile(r"^(\s*)(`{3,}|~{3,})")


def _blocked_fraction(content: str) -> float:
    """Fraction of content inside fenced blocks (CommonMark run-length),
    counting only blocks that clear the exhibit size floor — small inline
    snippets are prose, not exhibits."""
    lines = content.splitlines()
    total = sum(len(line) for line in lines)
    if total == 0:
        return 0.0
    block_size = 0
    open_len = 0  # length of the opening fence run; 0 = not in a block
    blocks = []
    for line in lines:
        match = _FENCE_RE.match(line)
        if open_len == 0:
            if match and len(match.group(2)) >= 3:
                open_len = len(match.group(2))
                block_size = 0
            continue
        if match and len(match.group(2)) >= open_len:
            blocks.append(block_size)
            open_len = 0
            continue
        block_size += len(line)
    if open_len:
        blocks.append(block_size)  # unclosed opener: paste-like remainder
    exhibit_chars = sum(size for size in blocks if size >= EXHIBIT_BLOCK_FLOOR)
    return exhibit_chars / total


_project_cache: dict = {}


def detect_project_resolution(cwd: str | None = None) -> tuple[str, str]:
    """Resolve the stable project key for `cwd` and name the step that won:
    (project, step), step one of 'remote', 'common-dir', 'basename' — or
    ('', '') when there is nothing to resolve: no directory, or a
    filesystem root (a root has no basename, so the terminal fallback
    yields no name and gets no step). Worktree-safe: the common dir
    resolves through the worktree's .git file to the main checkout.

    This process's own directory is never the answer. One daemon serves
    every session from cwd `/`, so resolving that for a turn whose client
    sent nothing stamped it with the basename of `/` — empty, which the
    final fallback used to render as the literal name `unknown`.

    The value is a project key, not a path: when no git identity exists the
    terminal fallback yields the directory's basename or empty, never the
    directory itself (DV-192)."""
    if not cwd:
        return "", ""
    directory = cwd
    try:
        remote = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=directory,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if remote.returncode == 0 and remote.stdout.strip():
            url = remote.stdout.strip().rstrip("/").removesuffix(".git")
            name = url.rsplit("/", 1)[-1]
            if name:
                return name, "remote"
    except (OSError, subprocess.TimeoutExpired):
        pass
    try:
        common = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=directory,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if common.returncode == 0:
            path = common.stdout.strip()
            if path == ".git":
                path = directory
            resolved = Path(directory) / path if not os.path.isabs(path) else Path(path)
            name = resolved.parent.name if resolved.name == ".git" else resolved.name
            if name and name != "unknown":
                return name, "common-dir"
    except (OSError, subprocess.TimeoutExpired):
        pass
    # A filesystem root has no basename ('/'): the fallback produced no
    # project, so it reports no step either — the session row reads
    # unknown, never a made-up type for a name that does not exist.
    name = os.path.basename(os.path.abspath(directory))
    if not name:
        return "", ""
    return name, "basename"


# The coarse type the session registry records, per chain step: remote and
# common-dir are both repo identity (a worktree resolving through its common
# dir is repo-based); the terminal fallback is the directory itself. The
# fine step stays available here for diagnostics; only the coarse type is
# stored (no consumer for the fine step exists today).
STEP_PROJECT_TYPES = {
    "remote": "repo",
    "common-dir": "repo",
    "basename": "directory",
}


def project_type_of(step: str) -> str:
    """The coarse project_type a chain step maps to: 'repo' | 'directory',
    or '' for a resolution that produced nothing (no cwd, or a filesystem
    root) — unknown, not a type."""
    return STEP_PROJECT_TYPES.get(step, "")


def detect_project(cwd: str | None = None) -> str:
    """detect_project_resolution's project name, for callers that want only
    the what."""
    return detect_project_resolution(cwd)[0]


def resolve_project_with_type(cwd: str | None = None) -> tuple[str, str]:
    """(project, project_type) memoized per cwd — the pair a session
    registration records. The chain resolves once per directory; every site
    that needs both values calls THIS once, and resolve_project serves the
    callers that want only the name."""
    if not cwd:
        return "", ""
    directory = os.path.abspath(cwd)
    if directory not in _project_cache:
        _project_cache[directory] = detect_project_resolution(directory)
    project, step = _project_cache[directory]
    return project, project_type_of(step)


def resolve_project(cwd: str | None = None) -> str:
    """resolve_project_with_type's project name, for callers that want only
    the what. Memoized per cwd — a session's cwd is stable, so its project
    resolves once; git remotes don't change mid-session."""
    return resolve_project_with_type(cwd)[0]


def capture_source(project: str, conversation_id: str) -> str:
    """Capture source grammar: cursor:<project>:<conv8> — the middle slot is
    the resolved stable name, never the worktree basename (provenance fix)."""
    return f"cursor:{project}:{conversation_id[:8]}"


def deliberate_source(label: str, project: str | None = None) -> str:
    """Compound deliberate source (convention:example): head is the
    classification label, tail carries the project."""
    if project:
        return f"{label}:{project}"
    return label
