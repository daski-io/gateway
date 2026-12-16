#!/usr/bin/env python3
"""Fail when CI or a Dockerfile would pull an image from Docker Hub.

GitHub's shared runners share IP addresses, and Docker Hub rate-limits
anonymous pulls per address, so a Docker Hub pull fails builds at random
(HTTP 429). Every image comes from Google's Docker Hub mirror
(mirror.gcr.io, the same digests) or from GitHub's registry (ghcr.io).

Checked in tracked workflow and action files, Dockerfiles and Containerfiles,
and compose files:
- image references (`image:`, `uses: docker://`, `docker run|create|pull`,
  `FROM` and the ARG defaults it uses, `RUN --mount=from=`, `COPY --from=`,
  `# syntax=`, buildx `driver-opts image=`) must name mirror.gcr.io or
  ghcr.io, a variable, or an image the same file builds;
- no explicit docker.io, index.docker.io or registry-1.docker.io;
- an SBOM is generated with a named scanner (`generator=...`), never the
  default one BuildKit pulls from Docker Hub (`--sbom=true`, `sbom: true`,
  `--attest type=sbom` or `attests: type=sbom` without a generator);
- a workflow that sets up a buildx builder gives it the BuildKit
  configuration that mirrors docker.io to mirror.gcr.io, so a pull no file
  names (a frontend, a scanner, a base) goes through the mirror too.

Usage: python3 .github/scripts/check-image-sources.py [--self-test | repository root]
Exits 1 and lists each finding as path:line: reason.
"""

from __future__ import annotations

import os
import pathlib
import re
import shlex
import subprocess
import sys
import tempfile

ALLOWED = ("mirror.gcr.io/", "ghcr.io/")
DOCKER_HUB = re.compile(r"(?<![\w.-])(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)/")
MIRROR_CONFIG = re.compile(
    r'\[registry\."docker\.io"\][^\[]*mirrors\s*=\s*\[\s*"mirror\.gcr\.io"', re.S
)
# docker run/create options that take a separate value.
VALUE_OPTIONS = set(
    [
        "-a",
        "--attach",
        "-c",
        "--cpu-shares",
        "-e",
        "--env",
        "--env-file",
        "--entrypoint",
        "--name",
        "-w",
        "--workdir",
        "--network",
        "--net",
        "-p",
        "--publish",
        "-u",
        "--user",
        "--mount",
        "--platform",
        "-l",
        "--label",
        "--label-file",
        "--add-host",
        "--cap-add",
        "--cap-drop",
        "-m",
        "--memory",
        "--memory-swap",
        "--memory-reservation",
        "--cpus",
        "--cpuset-cpus",
        "--cpuset-mems",
        "--shm-size",
        "--ulimit",
        "--device",
        "--tmpfs",
        "--pull",
        "--hostname",
        "-h",
        "--domainname",
        "--security-opt",
        "--log-driver",
        "--log-opt",
        "--restart",
        "--stop-signal",
        "--stop-timeout",
        "--ipc",
        "--pid",
        "--uts",
        "--userns",
        "--cgroupns",
        "--cgroup-parent",
        "--gpus",
        "--runtime",
        "--dns",
        "--dns-search",
        "--dns-option",
        "--group-add",
        "--health-cmd",
        "--health-interval",
        "--health-timeout",
        "--health-retries",
        "--health-start-period",
        "--cidfile",
        "--expose",
        "--sysctl",
        "--ip",
        "--ip6",
        "--mac-address",
        "--link",
        "--volumes-from",
        "--isolation",
        "--storage-opt",
        "--blkio-weight",
        "--oom-score-adj",
        "--annotation",
        "-v",
        "--volume",
    ]
)


def default_of(reference: str) -> str | None:
    """The fallback in ${VAR:-default} or ${VAR-default}, which is what runs when VAR is unset."""
    match = re.fullmatch(r"\$\{\w+:?-(.+)\}", reference.strip().strip("'\""))
    return match.group(1) if match else None


def allowed(reference: str, local: set[str]) -> bool:
    ref = reference.strip().strip("'\"")
    fallback = default_of(ref)
    if fallback is not None:
        return allowed(fallback, local)
    if re.match(r"\$\{?\w+\}?/", ref):
        return False  # A registry from a variable could be Docker Hub.
    if not ref or ref.startswith(("$", "{{")) or "${{" in ref:
        return True
    if ref.startswith(ALLOWED):
        return True
    return ref in local or ref.split("@", 1)[0] in local or ref.split(":", 1)[0] in local


def strip_comment(line: str) -> str:
    return "" if line.lstrip().startswith("#") else line


def join_continuations(text: str) -> list[tuple[int, str]]:
    """Lines with shell continuations joined, keeping the first line number."""
    out: list[tuple[int, str]] = []
    buffer, start = "", 0
    for number, raw in enumerate(text.splitlines(), 1):
        line = strip_comment(raw)
        if buffer:
            buffer += " " + line.strip()
        else:
            buffer, start = line, number
        if buffer.rstrip().endswith("\\"):
            buffer = buffer.rstrip()[:-1]
            continue
        out.append((start, buffer))
        buffer = ""
    if buffer:
        out.append((start, buffer))
    return out


def run_commands(text: str) -> list[tuple[int, str]]:
    """Each shell command of a workflow: a folded `run: >` block is one command, a literal `run: |` block one per line."""
    raw = text.splitlines()
    out: list[tuple[int, str]] = []
    index = 0
    while index < len(raw):
        line = raw[index]
        block = re.match(r"^(\s*)(?:-\s*)?run:\s*([>|])[-+]?\s*$", line)
        if not block:
            inline = re.match(r"^\s*(?:-\s*)?run:\s*(.+)$", line)
            if inline:
                out.append((index + 1, inline.group(1)))
            index += 1
            continue
        indent, style = len(block.group(1)), block.group(2)
        body: list[tuple[int, str]] = []
        index += 1
        while index < len(raw) and (
            not raw[index].strip() or len(raw[index]) - len(raw[index].lstrip()) > indent
        ):
            if raw[index].strip():
                body.append((index + 1, raw[index]))
            index += 1
        if style == ">" and body:
            out.append((body[0][0], " ".join(strip_comment(text).strip() for _, text in body)))
        elif body:
            joined = join_continuations("\n".join(text for _, text in body))
            out.extend((body[0][0] + n - 1, command) for n, command in joined)
    return out


def built_tags(text: str, commands: list[tuple[int, str]]) -> set[str]:
    """Images the file builds: `-t`/`--tag` of a docker build, and build-push-action `tags:`."""
    tags: set[str] = set()
    for _, command in commands:
        for build in re.finditer(r"\bdocker\s+(?:buildx\s+|image\s+)?build\b([^;&|\n]*)", command):
            tags.update(
                re.findall(r"(?:^|\s)(?:-t|--tag)[\s=]+[\"']?([\w./:@${}-]+)", build.group(1))
            )
    for step in re.finditer(
        r"^(\s*)-\s*uses:\s*docker/build-push-action[^\n]*\n((?:\1\s+[^\n]*\n|\s*\n)*)", text, re.M
    ):
        listed = re.search(
            r"^(\s*)tags:\s*\|?\s*([^\n]*)\n((?:\1\s+[^\n]*\n)*)", step.group(2), re.M
        )
        if listed:
            values = listed.group(2) + "\n" + listed.group(3)
            tags.update(v.strip(" -'\"") for v in re.split(r"[\n,]", values) if v.strip(" -'\""))
    return tags


def docker_images(command: str) -> list[str]:
    """The image named by each docker run, create or pull in a command."""
    images = []
    pattern = r"\bdocker\s+(?:container\s+|image\s+)?(?:run|create|pull)\b([^;&|\n]*)"
    for match in re.finditer(pattern, command):
        rest = match.group(1)
        try:
            tokens = shlex.split(rest, posix=True)
        except ValueError:
            tokens = rest.split()
        skip = False
        for token in tokens:
            if skip:
                skip = False
                continue
            if token.startswith("-"):
                if "=" not in token and token in VALUE_OPTIONS:
                    skip = True
                continue
            images.append(token)
            break
    return images


def sbom_without_generator(line: str) -> bool:
    if re.search(r"--sbom(=true)?(\s|$)", line) or re.search(r"^\s*sbom:\s*[\"']?true\b", line):
        return True
    attest = re.search(
        r"(?:--attest[\s=]+|^\s*(?:-\s*)?attests:\s*)[\"']?([^\s\"']*type=sbom[^\s\"']*)", line
    )
    return bool(attest and "generator=" not in attest.group(1))


def block_attests(text: str) -> list[int]:
    """Lines of `attests: |` blocks that ask for an SBOM without naming its scanner."""
    lines = []
    for block in re.finditer(r"^(\s*)attests:\s*\|[-+]?\s*\n((?:\1\s+[^\n]*\n)*)", text, re.M):
        body = block.group(2)
        if "type=sbom" in body and "generator=" not in body:
            lines.append(text.count("\n", 0, block.start()) + 1)
    return lines


def check_workflow(path: pathlib.Path, text: str, findings: list[str]) -> None:
    for number in block_attests(text):
        findings.append(
            f"{path}:{number}: an SBOM without a named scanner pulls BuildKit's default from Docker Hub"
        )
    commands = run_commands(text)
    local = built_tags(text, commands)
    for number, line in join_continuations(text):
        if DOCKER_HUB.search(line):
            findings.append(f"{path}:{number}: names Docker Hub directly")
        if sbom_without_generator(line):
            findings.append(
                f"{path}:{number}: an SBOM without a named scanner pulls BuildKit's default from Docker Hub"
            )
        image = re.match(r"\s*(?:-\s*)?(?:image|container):\s*([^\s#]+)", line)
        if image and not allowed(image.group(1), local):
            findings.append(
                f"{path}:{number}: image {image.group(1)} is not pulled through mirror.gcr.io or ghcr.io"
            )
        action = re.match(r"\s*(?:-\s*)?uses:\s*[\"']?docker://([^\s\"'#]+)", line)
        if action and not allowed(action.group(1), local):
            findings.append(
                f"{path}:{number}: action image {action.group(1)} is not pulled through mirror.gcr.io"
            )
        for driver in re.findall(r"driver-opts?[\s:=]+[\"']?image=([^\s\"',]+)", line):
            if not allowed(driver, local):
                findings.append(
                    f"{path}:{number}: BuildKit image {driver} is not pulled through mirror.gcr.io"
                )
    for number, command in commands:
        for reference in docker_images(command):
            if not allowed(reference, local):
                findings.append(
                    f"{path}:{number}: docker pulls {reference}, not through mirror.gcr.io or ghcr.io"
                )
    builder = re.search(r"uses:\s*docker/setup-buildx-action|docker\s+buildx\s+create", text)
    if builder and not MIRROR_CONFIG.search(text):
        findings.append(
            f"{path}:1: a buildx builder without the BuildKit configuration mirroring docker.io to mirror.gcr.io"
        )


def check_dockerfile(path: pathlib.Path, text: str, findings: list[str]) -> None:
    stages: set[str] = set()
    defaults: dict[str, tuple[int, str]] = {}
    for number, raw in enumerate(text.splitlines(), 1):
        syntax = re.match(r"#\s*syntax\s*=\s*(\S+)", raw.strip())
        if syntax and not allowed(syntax.group(1), set()):
            findings.append(
                f"{path}:{number}: Dockerfile frontend {syntax.group(1)} is not pulled through mirror.gcr.io"
            )
        line = strip_comment(raw)
        if DOCKER_HUB.search(line):
            findings.append(f"{path}:{number}: names Docker Hub directly")
        arg = re.match(r"\s*ARG\s+(\w+)=(\S+)", line, re.I)
        if arg:
            defaults[arg.group(1)] = (number, arg.group(2))
        source = re.match(r"\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?", line, re.I)
        if source:
            image = source.group(1)
            variable = re.fullmatch(r"\$\{?(\w+)\}?", image) if default_of(image) is None else None
            if variable:
                if variable.group(1) in defaults and not allowed(
                    defaults[variable.group(1)][1], set()
                ):
                    at, value = defaults[variable.group(1)]
                    findings.append(
                        f"{path}:{at}: default {variable.group(1)} {value} is not pulled through mirror.gcr.io"
                    )
            elif image.lower() not in stages and image != "scratch" and not allowed(image, set()):
                findings.append(
                    f"{path}:{number}: base image {image} is not pulled through mirror.gcr.io"
                )
            if source.group(2):
                stages.add(source.group(2).lower())
        for other in re.findall(r"--(?:from|mount=[^\s]*?from)=([^\s,]+)", line):
            external = "/" in other or ":" in other
            if external and other.lower() not in stages and not allowed(other, set()):
                findings.append(
                    f"{path}:{number}: image {other} is not pulled through mirror.gcr.io"
                )


def check_compose(path: pathlib.Path, text: str, findings: list[str]) -> None:
    for number, raw in enumerate(text.splitlines(), 1):
        image = re.match(r"\s*image:\s*([^\s#]+)", strip_comment(raw))
        if image and not allowed(image.group(1), set()):
            findings.append(
                f"{path}:{number}: image {image.group(1)} is not pulled through mirror.gcr.io or ghcr.io"
            )


def kind_of(relative: pathlib.Path) -> str | None:
    name = relative.name.lower()
    parts = relative.parts
    if parts[:2] == (".github", "workflows") and relative.suffix in (".yml", ".yaml"):
        return "workflow"
    if parts[:2] == (".github", "actions") and name in ("action.yml", "action.yaml"):
        return "workflow"
    if name in ("dockerfile", "containerfile") or name.startswith(
        ("dockerfile.", "containerfile.")
    ):
        return "dockerfile"
    if name.endswith((".dockerfile", ".containerfile")):
        return "dockerfile"
    if re.match(r"(docker-)?compose([.-][\w.-]+)?\.ya?ml$", name):
        return "compose"
    return None


def tracked_files(root: pathlib.Path) -> list[pathlib.Path]:
    """The repository's tracked files (generated and ignored trees are not its own); every file outside Git."""
    try:
        listed = subprocess.run(
            [
                "git",
                "-C",
                str(root),
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
            capture_output=True,
            check=True,
        ).stdout
        return [pathlib.Path(os.fsdecode(name)) for name in listed.split(b"\0") if name]
    except (OSError, subprocess.CalledProcessError):
        skip = {"node_modules", ".git"}
        return [
            path.relative_to(root)
            for path in sorted(root.rglob("*"))
            if path.is_file() and not any(part in skip for part in path.relative_to(root).parts)
        ]


def check_tree(root: pathlib.Path) -> list[str]:
    findings: list[str] = []
    checks = {"workflow": check_workflow, "dockerfile": check_dockerfile, "compose": check_compose}
    for relative in sorted(tracked_files(root)):
        kind = kind_of(relative)
        path = root / relative
        if kind is None or not path.is_file():
            continue
        checks[kind](relative, path.read_text(encoding="utf-8", errors="replace"), findings)
    return findings


SELF_TEST_FILES = {
    ".github/workflows/bad.yml": """
jobs:
  test:
    services:
      db:
        image: postgres:16-bookworm
      cache:
        image: mirror.gcr.io/library/redis:7
    steps:
      - uses: docker/setup-buildx-action@v3
        with:
          driver-opts: image=moby/buildkit:buildx-stable-1
      - uses: docker://alpine:3
      - run: docker build -t app:ci .
      - run: >-
          docker run --rm -v "$PWD:/repo:ro"
          zricethezav/gitleaks:v8.28.0 detect
      - run: docker run --rm app:ci true
      - run: docker run --rm -t postgres:16 true
      - run: docker buildx build --sbom=true -t app:attest .
      - run: docker image pull docker.io/library/alpine:3
      - uses: docker/build-push-action@v6
        with:
          sbom: "true"
          attests: type=sbom
""",
    ".github/workflows/good.yml": """
jobs:
  build:
    steps:
      - uses: docker/setup-buildx-action@v3
        with:
          driver-opts: image=mirror.gcr.io/moby/buildkit:buildx-stable-1
          buildkitd-config-inline: |
            [registry."docker.io"]
              mirrors = ["mirror.gcr.io"]
      - uses: docker/build-push-action@v6
        with:
          tags: ghcr.io/example/app:1
          sbom: generator=mirror.gcr.io/docker/buildkit-syft-scanner:stable-1
      - run: docker run --rm ghcr.io/example/app:1 true
      - uses: docker/build-push-action@v6
        with:
          tags: app:1
          sbom: generator=mirror.gcr.io/docker/buildkit-syft-scanner:stable-1
      - run: docker run --rm app:1 true
""",
    ".github/workflows/trigger.yml": """
on:
  push:
    tags:
      - postgres:16
jobs:
  run:
    steps:
      - run: docker run --rm postgres:16 true
      - uses: docker/build-push-action@v6
        with:
          attests: |
            type=sbom
""",
    "Dockerfile": """# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim
ARG GOOD_BASE=mirror.gcr.io/library/node:22-bookworm-slim
FROM ${NODE_IMAGE} AS base
FROM ${GOOD_BASE} AS good
FROM python:3.13-slim
FROM base AS runtime
FROM ${PYTHON:-python:3.13-slim} AS fallback
FROM ${REGISTRY}/library/node:22 AS registry
RUN --mount=type=bind,from=busybox:1,target=/b true
COPY --from=good /usr/local/bin/node /node
""",
    "build/Containerfile": "FROM alpine:3\n",
    "compose.yaml": (
        "services:\n  db:\n    image: postgres:16\n  ok:\n    image: mirror.gcr.io/library/redis:7\n"
        "  env:\n    image: ${DB_IMAGE:-postgres:16}\n"
    ),
}
SELF_TEST_EXPECTED = [
    ".github/workflows/bad.yml:6: image postgres:16-bookworm",
    ".github/workflows/bad.yml:12: BuildKit image moby/buildkit",
    ".github/workflows/bad.yml:13: action image alpine:3",
    ".github/workflows/bad.yml:16: docker pulls zricethezav/gitleaks",
    ".github/workflows/bad.yml:19: docker pulls postgres:16",
    ".github/workflows/bad.yml:20: an SBOM without a named scanner",
    ".github/workflows/bad.yml:21: names Docker Hub directly",
    ".github/workflows/bad.yml:21: docker pulls docker.io/library/alpine",
    ".github/workflows/bad.yml:24: an SBOM without a named scanner",
    ".github/workflows/bad.yml:25: an SBOM without a named scanner",
    ".github/workflows/bad.yml:1: a buildx builder without the BuildKit configuration",
    "Dockerfile:1: Dockerfile frontend docker/dockerfile:1",
    "Dockerfile:2: default NODE_IMAGE node:24-bookworm-slim",
    "Dockerfile:6: base image python:3.13-slim",
    "Dockerfile:8: base image ${PYTHON:-python:3.13-slim}",
    "Dockerfile:9: base image ${REGISTRY}/library/node:22",
    "Dockerfile:10: image busybox:1",
    "build/Containerfile:1: base image alpine:3",
    "compose.yaml:3: image postgres:16",
    "compose.yaml:7: image ${DB_IMAGE:-postgres:16}",
    ".github/workflows/trigger.yml:9: docker pulls postgres:16",
    ".github/workflows/trigger.yml:12: an SBOM without a named scanner",
]


def self_test() -> int:
    """The guard, run on a temporary repository, catches each kind of Docker Hub pull and passes the rest."""
    with tempfile.TemporaryDirectory() as directory:
        root = pathlib.Path(directory)
        for name, text in SELF_TEST_FILES.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text, encoding="utf-8")
        subprocess.run(["git", "-C", directory, "init", "-q"], check=True)
        subprocess.run(["git", "-C", directory, "add", "-A"], check=True)
        findings = check_tree(root)
    missing = [text for text in SELF_TEST_EXPECTED if not any(f.startswith(text) for f in findings)]
    extra = [f for f in findings if not any(f.startswith(text) for text in SELF_TEST_EXPECTED)]
    if missing or extra:
        report = {"missing": missing, "unexpected": extra}
        print(f"image source self-test failed: {report}", file=sys.stderr)
        return 1
    print(f"image sources self-test: {len(findings)} Docker Hub pulls caught, the rest passed")
    return 0


def main() -> int:
    if sys.argv[1:2] == ["--self-test"]:
        return self_test()
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    findings = check_tree(root)
    if not any(kind_of(path) == "workflow" for path in tracked_files(root)):
        print(
            "image sources: no workflow file found; run from the repository root", file=sys.stderr
        )
        return 1
    for finding in findings:
        print(finding)
    if findings:
        print(
            f"{len(findings)} image source(s) would pull from Docker Hub; use mirror.gcr.io or ghcr.io "
            "(.github/scripts/check-image-sources.py).",
            file=sys.stderr,
        )
        return 1
    print("image sources: every image comes through mirror.gcr.io or ghcr.io")
    return 0


if __name__ == "__main__":
    sys.exit(main())
