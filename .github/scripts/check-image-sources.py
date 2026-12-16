#!/usr/bin/env python3
"""Fail when CI or a Dockerfile would pull an image from Docker Hub.

GitHub's shared runners share IP addresses, and Docker Hub rate-limits
anonymous pulls per address, so a Docker Hub pull fails builds at random
(HTTP 429). Every image comes from Google's Docker Hub mirror
(mirror.gcr.io, the same digests) or from GitHub's registry (ghcr.io).

Checked in .github/workflows/*.yml|yaml, Dockerfiles and compose files:
- image references (`image:`, `docker run|create|pull`, `FROM`, `ARG *IMAGE=`,
  `# syntax=`, buildx `driver-opts image=`) must name mirror.gcr.io or
  ghcr.io, a variable, or an image the same file builds (`-t`/`--tag`);
- no explicit docker.io, index.docker.io or registry-1.docker.io;
- an SBOM is generated with a named scanner (`--sbom=generator=...`), never
  the default one BuildKit pulls from Docker Hub (`--sbom=true`, `sbom: true`);
- a workflow that sets up a buildx builder gives it the BuildKit
  configuration that mirrors docker.io to mirror.gcr.io, so a pull no file
  names (a frontend, a scanner, a base) goes through the mirror too.

Usage: python3 .github/scripts/check-image-sources.py [--self-test | repository root]
Exits 1 and lists each finding as path:line: reason.
"""

from __future__ import annotations

import pathlib
import re
import shlex
import sys

ALLOWED = ("mirror.gcr.io/", "ghcr.io/")
DOCKER_HUB = re.compile(r"(?<![\w.-])(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)/")
MIRROR_CONFIG = re.compile(
    r'\[registry\."docker\.io"\][^\[]*mirrors\s*=\s*\[\s*"mirror\.gcr\.io"', re.S
)
# docker run/create options that take a separate value.
VALUE_OPTIONS = {
    "-v",
    "--volume",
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
    "--add-host",
    "--cap-add",
    "--cap-drop",
    "--memory",
    "-m",
    "--cpus",
    "--shm-size",
    "--ulimit",
    "--device",
    "--tmpfs",
    "--pull",
    "--hostname",
    "-h",
    "--security-opt",
    "--log-driver",
    "--log-opt",
    "--restart",
    "--stop-signal",
    "--stop-timeout",
    "--ipc",
    "--pid",
    "--gpus",
    "--runtime",
    "--dns",
    "--group-add",
    "--health-cmd",
    "--cidfile",
}


def allowed(reference: str, local: set[str]) -> bool:
    ref = reference.strip().strip("'\"")
    if not ref or ref.startswith(("$", "{{")) or "${{" in ref:
        return True
    if ref.startswith(ALLOWED):
        return True
    return ref in local or ref.split("@", 1)[0] in local or ref.split(":", 1)[0] in local


def strip_comment(line: str) -> str:
    return "" if line.lstrip().startswith("#") else line


def join_continuations(text: str) -> list[tuple[int, str]]:
    """Lines with shell continuations and YAML folded run blocks joined, keeping the first line number."""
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


def docker_images(command: str) -> list[str]:
    """The image named by each docker run, create or pull in a line."""
    images = []
    for match in re.finditer(
        r"\bdocker\s+(?:container\s+)?(?:run|create|pull)\b([^;&|\n]*)", command
    ):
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
            if token in ("&&", "||", ";", "|"):
                break
            images.append(token)
            break
    return images


def check_workflow(path: pathlib.Path, text: str, findings: list[str]) -> None:
    local = set(re.findall(r"(?:\s-t|\s--tag)[\s=]+[\"']?([\w./:@-]+)", text))
    lines = join_continuations(text)
    for number, line in lines:
        if DOCKER_HUB.search(line):
            findings.append(f"{path}:{number}: names Docker Hub directly")
        if re.search(r"--sbom(=true)?(\s|$)", line) or re.search(r"^\s*sbom:\s*true\b", line):
            findings.append(
                f"{path}:{number}: an SBOM without a named scanner pulls BuildKit's default from Docker Hub"
            )
        image = re.match(r"\s*(?:-\s*)?(?:image|container):\s*([^\s#]+)", line)
        if image and not allowed(image.group(1), local):
            findings.append(
                f"{path}:{number}: image {image.group(1)} is not pulled through mirror.gcr.io or ghcr.io"
            )
        for driver in re.findall(r"driver-opts?[\s:=]+[\"']?image=([^\s\"',]+)", line):
            if not allowed(driver, local):
                findings.append(
                    f"{path}:{number}: BuildKit image {driver} is not pulled through mirror.gcr.io"
                )
    for number, command in run_commands(text):
        for reference in docker_images(command):
            if not allowed(reference, local):
                findings.append(
                    f"{path}:{number}: docker pulls {reference}, not through mirror.gcr.io or ghcr.io"
                )
    if re.search(
        r"uses:\s*docker/setup-buildx-action|docker\s+buildx\s+create", text
    ) and not MIRROR_CONFIG.search(text):
        findings.append(
            f"{path}:1: a buildx builder without the BuildKit configuration mirroring docker.io to mirror.gcr.io"
        )


def check_dockerfile(path: pathlib.Path, text: str, findings: list[str]) -> None:
    stages: set[str] = set()
    for number, raw in enumerate(text.splitlines(), 1):
        syntax = re.match(r"#\s*syntax\s*=\s*(\S+)", raw.strip())
        if syntax and not allowed(syntax.group(1), set()):
            findings.append(
                f"{path}:{number}: Dockerfile frontend {syntax.group(1)} is not pulled through mirror.gcr.io"
            )
        line = strip_comment(raw)
        if DOCKER_HUB.search(line):
            findings.append(f"{path}:{number}: names Docker Hub directly")
        arg = re.match(r"\s*ARG\s+(\w*IMAGE\w*)=(\S+)", line, re.I)
        if arg and not allowed(arg.group(2), set()):
            findings.append(
                f"{path}:{number}: default {arg.group(1)} {arg.group(2)} is not pulled through mirror.gcr.io"
            )
        source = re.match(r"\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?", line, re.I)
        if source:
            image = source.group(1)
            if image.lower() not in stages and image != "scratch" and not allowed(image, set()):
                findings.append(
                    f"{path}:{number}: base image {image} is not pulled through mirror.gcr.io"
                )
            if source.group(2):
                stages.add(source.group(2).lower())
        copy = re.search(r"--from=([^\s]+)", line)
        if (
            copy
            and re.match(r"\s*COPY\b", line, re.I)
            and ("/" in copy.group(1) or ":" in copy.group(1))
            and copy.group(1).lower() not in stages
            and not allowed(copy.group(1), set())
        ):
            findings.append(
                f"{path}:{number}: COPY --from={copy.group(1)} is not pulled through mirror.gcr.io"
            )


def check_compose(path: pathlib.Path, text: str, findings: list[str]) -> None:
    for number, raw in enumerate(text.splitlines(), 1):
        image = re.match(r"\s*image:\s*([^\s#]+)", strip_comment(raw))
        if image and not allowed(image.group(1), set()):
            findings.append(
                f"{path}:{number}: image {image.group(1)} is not pulled through mirror.gcr.io or ghcr.io"
            )


SELF_TEST_WORKFLOW = """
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
      - run: docker build -t app:ci .
      - run: >-
          docker run --rm -v "$PWD:/repo:ro"
          zricethezav/gitleaks:v8.28.0 detect
      - run: docker run --rm app:ci true
      - run: docker buildx build --sbom=true -t app:attest .
      - run: docker pull docker.io/library/alpine:3
"""
SELF_TEST_DOCKERFILE = """# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS base
FROM python:3.13-slim
FROM base AS runtime
FROM mirror.gcr.io/library/node:22-bookworm-slim
"""


def self_test() -> int:
    """The guard still catches each kind of Docker Hub pull, and passes mirrored and local images."""
    findings: list[str] = []
    check_workflow(pathlib.Path("workflow.yml"), SELF_TEST_WORKFLOW, findings)
    check_dockerfile(pathlib.Path("Dockerfile"), SELF_TEST_DOCKERFILE, findings)
    expected = [
        "image postgres:16-bookworm",
        "BuildKit image moby/buildkit",
        "docker pulls zricethezav/gitleaks",
        "an SBOM without a named scanner",
        "names Docker Hub directly",
        "docker pulls docker.io/library/alpine",
        "a buildx builder without the BuildKit configuration",
        "frontend docker/dockerfile:1",
        "default NODE_IMAGE node:24-bookworm-slim",
        "base image python:3.13-slim",
    ]
    missing = [text for text in expected if not any(text in finding for finding in findings)]
    wrong = [
        finding
        for finding in findings
        if any(ok in finding for ok in ("redis", "app:ci", "${NODE_IMAGE}", "base image base"))
    ]
    if missing or wrong or len(findings) != len(expected):
        print(
            "image source self-test failed",
            {"missing": missing, "wrong": wrong, "findings": findings},
            file=sys.stderr,
        )
        return 1
    print(
        f"image sources self-test: {len(findings)} Docker Hub pulls caught, mirrored and local images passed"
    )
    return 0


def main() -> int:
    if sys.argv[1:2] == ["--self-test"]:
        return self_test()
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    skip = {"node_modules", ".git", "dist", "build", "coverage", ".venv", "vendor"}
    findings: list[str] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or any(part in skip for part in path.relative_to(root).parts[:-1]):
            continue
        relative = path.relative_to(root)
        name = path.name
        text = path.read_text(encoding="utf-8", errors="replace")
        if relative.parts[:2] == (".github", "workflows") and path.suffix in (".yml", ".yaml"):
            check_workflow(relative, text, findings)
        elif name == "Dockerfile" or name.startswith("Dockerfile.") or name.endswith(".Dockerfile"):
            check_dockerfile(relative, text, findings)
        elif re.match(r"(docker-)?compose(\.[\w-]+)?\.ya?ml$", name):
            check_compose(relative, text, findings)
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
