#!/usr/bin/env python3
"""Install and run a local Git commit and push guard."""

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unicodedata


HOOKS = {
    "pre-commit": "staged --identity --commit-review",
    "pre-merge-commit": "staged --identity --commit-review",
    "pre-applypatch": "staged --identity --commit-review",
    "commit-msg": "message",
    "applypatch-msg": "message",
    "pre-push": "push",
}
MAX_BYTES = 16 * 1024 * 1024
GUARD_VERSION = "1.0.0"
DEFAULT_SOURCE = "https://github.com/rovertang/rover-vibe-coding.git"
MANAGED_FILES = ("git_guard.py", "README.md", "AGENTS.snippet.md", "gitignore.fragment")
CACHE_VERSION = 1
MAX_BATCH_FILES = 1000
MAX_BATCH_BYTES = 64 * 1024 * 1024
PRIVATE_DIR = Path.home() / ".config" / "git-guard"
PRIVATE_WORDS = PRIVATE_DIR / "private.txt"
SOURCE_OVERRIDE = PRIVATE_DIR / "source"
VERSION_PATTERN = re.compile(r'^GUARD_VERSION = "(\d+\.\d+\.\d+)"$', re.M)
# Quotes and code-span markers delimit an address in prose, so they are not part of
# the local part even though RFC 5322 atext would accept them.
EMAIL = re.compile(r"[\w.!#$%&*+/=?^{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}", re.I)
PUBLIC_EMAIL = re.compile(
    r"(?:[a-z0-9+-]+@users\.noreply\.github\.com|[\w.+-]+@example\.(?:com|org|net))",
    re.I,
)
ASSIGNMENT_PATTERN = re.compile(
    r"""(?ix)(?<![\w-])
    (?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd)
    ["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;\#"'<>]+))
    """
)
PLACEHOLDER_VALUES = frozenset((
    "your_api_key", "your_token", "your_password", "your_client_secret",
    "replace_me", "changeme", "example", "placeholder", "xxx",
))
HOME_PATH = re.compile(
    r"(?i)(?:/(?:home|users|mnt/[a-z]/users|var/home)/|"
    r"\b[a-z]:[\\/](?:users[\\/])?)[^\s/\\<>\x22']+"
    r"|(?<![\w/])/(?:root|run/user/\d+)(?=/)"
    r"|\\\\[a-z0-9_.-]+\\[a-z0-9_. $-]+", re.I,
)
PHONE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
CN_ID = re.compile(r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])"
                   r"(?:0[1-9]|[12]\d|3[01])\d{3}[\dxX](?!\w)")
IPV4 = re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])")
IPV6 = re.compile(r"(?<![\w:])[a-f0-9]*:[a-f0-9]*:[a-f0-9:]+(?![\w:])", re.I)
# Numeric network addresses let this policy file pass the same check as project code.
PRIVATE_NETWORKS = tuple(ipaddress.IPv4Network(network) for network in (
    (0x0A000000, 8), (0xAC100000, 12), (0xC0A80000, 16), (0x64400000, 10),
    (0xA9FE0000, 16),
)) + tuple(ipaddress.IPv6Network(network) for network in (
    (0xFC << 120, 7), (0xFE80 << 112, 10),
))
OPAQUE_SUFFIXES = frozenset("""
.png .jpg .jpeg .gif .webp .svgz .ico .bmp .tif .tiff .heic .avif .pdf
.zip .gz .bz2 .xz .7z .rar .tar .tgz .zst .jar .whl .apk
.doc .docx .xls .xlsx .ppt .pptx .odt .ods .odp .sqlite .sqlite3 .db
.mp3 .wav .ogg .flac .m4a .mp4 .mov .mkv .webm .avi .psd
.csv .tsv .parquet .ndjson .jsonl .har
""".split())
REVIEW_AS_TEXT = frozenset(".csv .tsv .ndjson .jsonl .har".split())
REVIEWABLE_RULES = frozenset((
    "私人绝对路径", "疑似直接写入的凭据", "Gitleaks 凭据",
    "疑似中国大陆手机号", "邮箱待确认", "文件路径含邮箱待确认",
))
FILE_STEMS = frozenset((
    ".netrc", "_netrc", ".git-credentials", "id_rsa", "id_ed25519", "id_ecdsa",
    "id_dsa", "credentials.json", "secrets.json", "blocklist.txt",
))
ENV_EXAMPLES = frozenset((".env.example", ".env.sample", ".env.template"))
COMMIT_REVIEW_MODES = frozenset(("off", "ask", "on"))
CHANGELOG_PREFIXES = ("changelog", "history", "changes")
LFS_HEADER = b"version https://git-lfs.github.com/spec/v1"
OID = re.compile(rb"(?:[0-9a-f]{40}|[0-9a-f]{64})")


class GuardError(Exception):
    pass


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def git(*arguments, data=None, optional=False, cwd=None):
    env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1", GIT_LITERAL_PATHSPECS="1")
    result = subprocess.run(
        ["git", *arguments], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=env, check=False, cwd=cwd,
    )
    if result.returncode == 1 and optional:
        return b""
    if result.returncode:
        raise GuardError(f"Git 操作失败（{arguments[0]}），请在目标仓库内检查。")
    return result.stdout


def git_path(*arguments):
    return Path(os.fsdecode(git("rev-parse", "--path-format=absolute", *arguments)
                            .removesuffix(b"\n")))


def repository_paths():
    if git("rev-parse", "--is-inside-work-tree").strip() != b"true":
        raise GuardError("请在目标仓库的工作区里运行。")
    return git_path("--git-common-dir") / "git-guard", git_path("--git-path", "hooks")


def ensure_no_custom_hooks():
    # An explicit empty value also counts as configured.
    if git("config", "--get", "core.hooksPath", optional=True):
        raise GuardError("已有 core.hooksPath。请让仓库维护者把门禁接到现有 Hook。")


def hook_script(program, arguments):
    command = " ".join(shlex.quote(str(arg)) for arg in (sys.executable, program))
    return (f'#!/bin/sh\n# managed by git-guard\nexec {command} {arguments} "$@"\n').encode()


def managed_hook(path, program):
    """Whether a hook is an unmodified wrapper written by this installer.

    Hook arguments can change between releases, so an exact match is too strict when
    upgrading. A wrapper with the installer header, the expected program and only the
    trailing "$@" is still ours to rewrite.
    """
    if path.is_symlink() or not path.is_file():
        return False
    data = path.read_bytes()
    prefix = b"#!/bin/sh\n# managed by git-guard\nexec "
    if not data.startswith(prefix) or not data.endswith(b' "$@"\n'):
        return False
    command = data[len(prefix):-6].decode("utf-8", "replace")
    if "\n" in command:
        return False
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    return len(words) >= 2 and words[1] == str(program)


def write_atomic(path, data, mode):
    descriptor, name = tempfile.mkstemp(prefix=".git-guard-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
        os.chmod(name, mode)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def find_scanner():
    executable = shutil.which("gitleaks")
    if not executable:
        raise GuardError("找不到 gitleaks。请先安装并确认当前环境运行 gitleaks version 成功。")
    return str(Path(executable).resolve())


def check_version(program, argument, minimum, label):
    result = subprocess.run([program, argument], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=15, check=False)
    match = re.search(rb"\b(\d+)\.(\d+)\.(\d+)\b", result.stdout)
    if result.returncode or not match or tuple(map(int, match.groups())) < minimum:
        required = ".".join(map(str, minimum))
        raise GuardError(f"请安装可运行的 {label} {required} 或更新版。")
    return match.group().decode("ascii")


def prerequisites():
    git_executable = shutil.which("git")
    if not git_executable:
        raise GuardError("找不到 git。请先安装 Git，并在当前终端重新运行 check。")
    git_version = check_version(git_executable, "--version", (2, 35, 0), "Git")
    scanner = find_scanner()
    scanner_version = check_version(scanner, "version", (8, 19, 0), "Gitleaks")
    print(f"[git-guard] PASS 依赖检查 Git {git_version} / "
          f"Python {sys.version_info.major}.{sys.version_info.minor} / "
          f"Gitleaks {scanner_version}，git-guard {GUARD_VERSION}")
    return scanner


def scan_batch_with_gitleaks(executable, items, state):
    """Scan a mapping of {key: utf8_bytes} with batched `gitleaks dir` calls.

    Files are written under neutral names inside a private temporary directory and
    scanned with `cwd=scan_dir` and target `.` so Gitleaks path allowlists never
    bypass repository files regardless of their real path or extension.
    """
    if not items:
        return set()
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("GITLEAKS_")}
    leaked = set()
    entries = list(items.items())
    offset = 0
    while offset < len(entries):
        chunk = []
        chunk_bytes = 0
        while offset < len(entries):
            key, payload = entries[offset]
            if chunk and (len(chunk) >= MAX_BATCH_FILES
                          or chunk_bytes + len(payload) > MAX_BATCH_BYTES):
                break
            chunk.append((key, payload))
            chunk_bytes += len(payload)
            offset += 1
        with tempfile.TemporaryDirectory(prefix="git-guard-") as root:
            scan_dir = Path(root) / "scan"
            scan_dir.mkdir(mode=0o700)
            report_path = Path(root) / "report.json"
            name_to_key = {}
            for index, (key, payload) in enumerate(chunk):
                name = f"{index:06d}.txt"
                file_path = scan_dir / name
                file_path.write_bytes(payload)
                name_to_key[name] = key
            result = subprocess.run(
                [executable, "dir",
                 "--config", str(state / "gitleaks-default.toml"),
                 "--gitleaks-ignore-path", str(state / "empty.gitleaksignore"),
                 "--ignore-gitleaks-allow", "--redact=100", "--no-banner",
                 "--exit-code", "9", "--max-decode-depth", "2",
                 "--report-format", "json", "--report-path", str(report_path),
                 "."],
                cwd=scan_dir, env=env, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=300, check=False,
            )
            if result.returncode == 0:
                continue
            if result.returncode != 9:
                raise GuardError("Gitleaks 扫描失败。请检查安装状态与可执行文件版本。")
            try:
                findings = json.loads(report_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                raise GuardError("无法读取 Gitleaks 扫描报告。") from None
            if not isinstance(findings, list) or not findings:
                raise GuardError("Gitleaks 扫描返回了异常的空报告。")
            for item in findings:
                if not isinstance(item, dict) or not isinstance(item.get("File"), str):
                    raise GuardError("Gitleaks 扫描报告格式异常。")
                filename = item["File"].replace("\\", "/").rsplit("/", 1)[-1]
                key = name_to_key.get(filename)
                if key is None:
                    raise GuardError("Gitleaks 扫描报告包含无法映射的条目。")
                leaked.add(key)
    return leaked


def install(existing_hooks):
    scanner = prerequisites()
    if not existing_hooks:
        ensure_no_custom_hooks()
    state, hooks = repository_paths()
    if existing_hooks:
        hooks = state / "hooks"
    program = state / "git_guard.py"
    wrappers = {hooks / name: hook_script(program, args) for name, args in HOOKS.items()}
    for path, expected in wrappers.items():
        if path.is_symlink() or (path.exists() and path.read_bytes() != expected
                                 and not managed_hook(path, program)):
            raise GuardError(f"已有 {path.name} Hook。请让仓库维护者合并 Hook。")
    PRIVATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    hooks.mkdir(parents=True, exist_ok=True)
    write_atomic(state / "gitleaks-default.toml", b"[extend]\nuseDefault = true\n", 0o600)
    write_atomic(state / "empty.gitleaksignore", b"", 0o600)
    if scan_batch_with_gitleaks(scanner, {"baseline": b"git guard baseline\n"}, state):
        raise GuardError("Gitleaks 的基础测试返回了意外匹配。")
    if not PRIVATE_WORDS.exists():
        try:
            with PRIVATE_WORDS.open("x", encoding="utf-8") as stream:
                os.chmod(PRIVATE_WORDS, 0o600)
                stream.write("# 每行一个私人字面词条。以 # 开头的行是说明。\n")
        except FileExistsError:
            pass
    write_atomic(program, Path(__file__).read_bytes(), 0o600)
    write_atomic(state / "gitleaks-path", os.fsencode(scanner), 0o600)
    for path, expected in wrappers.items():
        write_atomic(path, expected, 0o755)
    doctor(existing_hooks)


def doctor(existing_hooks):
    if not existing_hooks:
        ensure_no_custom_hooks()
    state, hooks = repository_paths()
    if existing_hooks:
        hooks = state / "hooks"
    program = state / "git_guard.py"
    if not program.is_file():
        raise GuardError("当前仓库还没安装门禁，请先运行 install。")
    for name, args in HOOKS.items():
        path = hooks / name
        if (not path.is_file() or not os.access(path, os.X_OK)
                or path.read_bytes() != hook_script(program, args)):
            raise GuardError(f"{name} Hook 与当前脚本不一致，请运行 install 更新门禁。")
    guard = Scanner(state, False)
    if scan_batch_with_gitleaks(guard.executable, {"baseline": b"git guard baseline\n"}, state):
        raise GuardError("Gitleaks 的基础测试返回了意外匹配。")
    if existing_hooks:
        print(f"[git-guard] PASS 本地检查入口可运行，git-guard {GUARD_VERSION}。"
              "现有 Hook 的接入状态需实测。")
    else:
        print(f"[git-guard] PASS 已安装 {len(HOOKS)} 个 Hook，Gitleaks 可运行，"
              f"私人词库可读取，git-guard {GUARD_VERSION}。")
    vendored = git_path("--show-toplevel") / "git-guard" / "git_guard.py"
    installed_version = script_version(program.read_bytes())
    vendored_version = script_version(vendored.read_bytes()) if vendored.is_file() else None
    if vendored_version and vendored_version != installed_version:
        print(f"[git-guard] INFO 已安装副本是 {installed_version or '未版本化'}，"
              f"仓库模板是 {vendored_version}。请运行 install 或 upgrade。", file=sys.stderr)


def script_version(data):
    match = VERSION_PATTERN.search(data.decode("utf-8", "replace"))
    return match.group(1) if match else None


def version_key(version):
    return tuple(int(part) for part in version.split("."))


def upgrade_source(explicit):
    if explicit:
        return explicit
    environment = os.environ.get("GIT_GUARD_SOURCE", "").strip()
    if environment:
        return environment
    try:
        stored = SOURCE_OVERRIDE.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        stored = ""
    return stored or DEFAULT_SOURCE


class TemplateSource:
    """A released git-guard template, from a local Git repository or a clone."""

    def __init__(self, location):
        self.location = location
        self.root = None
        self.temporary = None
        self.releases = {}

    def __enter__(self):
        path = Path(self.location).expanduser()
        if path.is_dir():
            root = None
            for candidate in (path, path.parent):
                if ((candidate / ".git").exists()
                        and (candidate / "git-guard" / "git_guard.py").is_file()):
                    root = candidate.resolve()
                    break
            if root is None:
                raise GuardError(f"{self.location} 不是包含 git-guard/ 的 Git 仓库。")
            self.root = root
        else:
            self.temporary = tempfile.mkdtemp(prefix="git-guard-source-")
            result = subprocess.run(
                ["git", "clone", "--quiet", self.location, self.temporary],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False,
            )
            if result.returncode:
                raise GuardError(f"无法获取升级源 {self.location}，请检查网络和地址。")
            self.root = Path(self.temporary)
            if not (self.root / "git-guard" / "git_guard.py").is_file():
                raise GuardError(f"升级源 {self.location} 里没有 git-guard/。")
        for tag in git("tag", "--list", "v*", cwd=self.root).decode("utf-8").splitlines():
            match = re.fullmatch(r"v(\d+\.\d+\.\d+)", tag.strip())
            if match:
                self.releases[match.group(1)] = tag.strip()
        if not self.releases:
            raise GuardError("升级源还没有 vX.Y.Z 发布 tag，请先发布版本。")
        return self

    def __exit__(self, *_exception):
        if self.temporary:
            shutil.rmtree(self.temporary, ignore_errors=True)
        return False

    def latest(self):
        return max(self.releases, key=version_key)

    def read(self, version, name):
        """Return the released bytes of one template file, or None if it has none."""
        try:
            return git("show", f"{self.releases[version]}:git-guard/{name}", cwd=self.root)
        except GuardError:
            return None

    def known_content(self, data):
        """Whether the source repository ever contained exactly this file content.

        Unmodified copies of any earlier template are therefore safe to replace,
        while a project-specific edit is reported instead of being overwritten.
        """
        digest = git("hash-object", "--stdin", data=data, cwd=self.root).strip()
        try:
            git("cat-file", "-e", digest.decode("ascii"), cwd=self.root)
        except GuardError:
            return False
        return True


def target_state(root):
    directory = git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=root)
    return Path(os.fsdecode(directory.rstrip(b"\n"))) / "git-guard"


def upgrade_plan(root, source, version, force):
    guard_dir = root / "git-guard"
    script = guard_dir / "git_guard.py"
    if not script.is_file():
        raise GuardError(f"{root} 没有 git-guard/git_guard.py，请先复制模板。")
    current = script_version(script.read_bytes())
    if current and version_key(version) < version_key(current) and not force:
        raise GuardError(f"目标版本 {version} 低于当前版本 {current}；如需回退，请加 --force。")
    installed = target_state(root) / "git_guard.py"
    installed_bytes = installed.read_bytes() if installed.is_file() else None
    entries = []
    for name in MANAGED_FILES:
        data = source.read(version, name)
        path = guard_dir / name
        if data is None:
            entries.append((name, path, None, "missing"))
        elif not path.is_file():
            entries.append((name, path, data, "create"))
        elif path.read_bytes() == data:
            entries.append((name, path, data, "current"))
        elif (force or source.known_content(path.read_bytes())
                or (name == "git_guard.py" and installed_bytes == path.read_bytes())):
            entries.append((name, path, data, "update"))
        else:
            entries.append((name, path, data, "conflict"))
    installed_version = script_version(installed_bytes) if installed_bytes else None
    return entries, current, installed_version, installed_bytes is not None


def reinstall_gate(root):
    program = root / "git-guard" / "git_guard.py"
    arguments = [sys.executable, str(program), "install"]
    if (target_state(root) / "hooks").is_dir():
        arguments.append("--existing-hooks")
    result = subprocess.run(arguments, cwd=root, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    output = (result.stdout + result.stderr).decode("utf-8", "replace").strip()
    lines = [line for line in output.splitlines() if line.strip()]
    if result.returncode:
        raise GuardError(lines[-1].removeprefix("[git-guard] FAIL ") if lines
                         else "重新安装门禁失败，请运行 doctor。")
    return lines[-1] if lines else f"[git-guard] PASS 已重装门禁，git-guard {GUARD_VERSION}。"


def upgrade_repository(root, source, version, force, dry_run, install, label):
    entries, current, installed_version, gate_installed = upgrade_plan(
        root, source, version, force
    )
    changes = [(name, action) for name, _path, _data, action in entries
               if action in ("update", "create")]
    conflicts = [name for name, _path, _data, action in entries if action == "conflict"]
    headline = (f"检查 {version}" if current == version
                else f"升级 {current or '未版本化'} → {version}")
    print(f"[git-guard] {label}{headline}（{source.releases[version]}，"
          f"来源 {source.location}）")
    for name in conflicts:
        print(f"  {name} 本地内容与模板历史不一致，已跳过，请手工合并")
    if "git_guard.py" in conflicts:
        print(f"[git-guard] FAIL {label}git_guard.py 有本地改动，升级已取消。"
              "确认后用 --force 覆盖。", file=sys.stderr)
        return False
    for name, action in changes:
        print(f"  {name} {'新增' if action == 'create' else '更新'}")
    if not changes and not conflicts and gate_installed and installed_version == version:
        print(f"[git-guard] PASS {label}已是最新版本 {version}。")
        return True
    if dry_run:
        print("[git-guard] DRY RUN 未写入文件，也未重装门禁。")
        return not conflicts
    for name, path, data, action in entries:
        if action in ("update", "create"):
            write_atomic(path, data, 0o644)
    if not gate_installed:
        print(f"[git-guard] INFO {label}该仓库还没安装门禁，更新文件后请运行 install。")
    elif install:
        print(reinstall_gate(root))
    else:
        print(f"[git-guard] INFO {label}已更新文件，未重装门禁（--no-install）。")
    if git("ls-files", "--", "git-guard", cwd=root):
        print(f"[git-guard] INFO {label}git-guard/ 有未提交更新，请 review 后提交。")
    return not conflicts


def pending_files(root, source, version):
    pending = []
    for name in MANAGED_FILES:
        data = source.read(version, name)
        if data is None:
            continue
        path = root / "git-guard" / name
        if not path.is_file() or path.read_bytes() != data:
            pending.append(name)
    return pending


def report_versions(roots, source, version, labels):
    drift = 0
    for root in roots:
        script = root / "git-guard" / "git_guard.py"
        if not script.is_file():
            continue
        label = labels[root]
        current = script_version(script.read_bytes())
        installed_path = target_state(root) / "git_guard.py"
        gate_installed = installed_path.is_file()
        installed = (script_version(installed_path.read_bytes())
                     if gate_installed else None)
        pending = pending_files(root, source, version)
        if gate_installed and installed == version and not pending:
            print(f"[git-guard] PASS {label}本地 {current or '未版本化'}，"
                  f"已安装 {installed}，与最新版 {version} 一致。")
        else:
            drift += 1
            detail = f"{len(pending)} 个文件待更新" if pending else "安装副本未更新"
            print(f"[git-guard] INFO {label}本地 {current or '未版本化'}，已安装 "
                  f"{installed or ('未版本化' if gate_installed else '未安装')}，"
                  f"最新 {version}，{detail}。")
    return 0 if not drift else 1


def managed_repositories(root):
    found = []
    for directory, children, _files in os.walk(root):
        children[:] = sorted(
            child for child in children
            if child not in (".git", "node_modules", ".venv", "venv", "__pycache__",
                             ".tox", ".mypy_cache")
        )
        path = Path(directory)
        if (path / ".git").exists():
            children[:] = []
            if not (path / "git-guard" / "git_guard.py").is_file():
                continue
            try:
                installed = (target_state(path) / "git_guard.py").is_file()
            except GuardError:
                installed = False
            if installed:
                found.append(path)
    return found


def upgrade_command(args):
    target = args.target_version
    if target is not None and not re.fullmatch(r"\d+\.\d+\.\d+", target):
        raise GuardError("--version 需要 X.Y.Z 形式的版本号。")
    with TemplateSource(upgrade_source(args.source)) as source:
        version = target or source.latest()
        if version not in source.releases:
            available = ", ".join(sorted(source.releases, key=version_key))
            raise GuardError(f"升级源没有 {version}；可用版本：{available}。")
        released = source.read(version, "git_guard.py")
        if released is None or script_version(released) != version:
            raise GuardError(f"升级源 {source.releases[version]} 的脚本版本与 tag 不一致，"
                             "请先修正发布。")
        if args.all:
            scan_root = Path(args.all).expanduser().resolve()
            if not scan_root.is_dir():
                raise GuardError(f"{args.all} 不是目录。")
            roots = [path for path in managed_repositories(scan_root)
                     if path.resolve() != source.root]
            if not roots:
                raise GuardError(f"{args.all} 下没有找到已接入门禁的仓库。")
            labels = {path: os.path.relpath(path, scan_root) + "：" for path in roots}
        else:
            root = git_path("--show-toplevel")
            roots = [root]
            labels = {root: ""}
        if args.check:
            return report_versions(roots, source, version, labels)
        failed = 0
        for root in roots:
            try:
                if not upgrade_repository(root, source, version, args.force,
                                          args.dry_run, not args.no_install, labels[root]):
                    failed += 1
            except GuardError as error:
                print(f"[git-guard] FAIL {labels[root]}{error}", file=sys.stderr)
                failed += 1
        if len(roots) > 1:
            print(f"[git-guard] 处理 {len(roots)} 个仓库，{len(roots) - failed} 个完成，"
                  f"{failed} 个待处理。")
        return 0 if not failed else 1


def normalize(text):
    return unicodedata.normalize("NFKC", text).replace("\u200b", "").replace("\ufeff", "")


def private_ip(line):
    for pattern in (IPV4, IPV6):
        for match in pattern.finditer(line):
            try:
                address = ipaddress.ip_address(match.group())
            except ValueError:
                continue
            address = getattr(address, "ipv4_mapped", None) or address
            if any(address in network for network in PRIVATE_NETWORKS):
                return True
    return False


def find_emails(line):
    """Yield addresses whose local part is more than punctuation.

    A quoted or backticked file mention such as '@AGENTS.md' would otherwise read as
    an address with the quote in its local part and block the commit as an
    unconfirmed email.
    """
    for match in EMAIL.finditer(line):
        if any(character.isalnum() for character in match.group().partition("@")[0]):
            yield match.group()


def literal_secret(line):
    for match in ASSIGNMENT_PATTERN.finditer(line):
        quoted, single_quoted, unquoted = match.groups()
        value = (quoted or single_quoted or unquoted).strip()
        if (value and value.casefold() not in PLACEHOLDER_VALUES
                and not value.startswith(("${", "{{", "<", "$"))
                and (unquoted is None
                     or not re.match(r"[a-z_][\w.]*[([]|(?:os|process|env)\.", value, re.I))):
            return True
    return False


def decode_text(data):
    if data.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        return data.decode("utf-32", errors="replace")
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", errors="replace")
    if b"\x00" in data:
        return None
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return None


def sensitive_filename(path):
    name = path.rpartition("/")[2].casefold()
    if name in ENV_EXAMPLES:
        return False
    return (name in FILE_STEMS or name == ".env" or name.startswith(".env.")
            or Path(name).suffix in {".pem", ".key", ".p12", ".pfx", ".kdbx", ".jks"})


def batch_check_objects(kind, oids, size_error):
    unique = list(dict.fromkeys(oids))
    if not unique:
        return {}
    expected_kind = kind.encode("ascii")
    payload = ("\n".join(unique) + "\n").encode("ascii")
    raw = git("cat-file", "--batch-check=%(objecttype) %(objectsize)", data=payload)
    lines = raw.splitlines()
    if len(lines) != len(unique):
        raise GuardError("检查 Git 对象大小失败。")
    sizes = {}
    for oid, line in zip(unique, lines):
        parts = line.split(b" ")
        if len(parts) != 2 or parts[0] != expected_kind:
            raise GuardError("无法读取 Git 对象或对象类型异常。")
        size = int(parts[1])
        if size > MAX_BYTES:
            raise GuardError(size_error)
        sizes[oid] = size
    return sizes


def batch_read_objects(kind, oids):
    unique = list(dict.fromkeys(oids))
    if not unique:
        return {}
    expected_kind = kind.encode("ascii")
    payload = ("\n".join(unique) + "\n").encode("ascii")
    raw = git("cat-file", "--batch", data=payload)
    objects = {}
    pos = 0
    for expected_oid in unique:
        nl = raw.find(b"\n", pos)
        if nl == -1:
            raise GuardError("读取 Git 对象输出不完整。")
        parts = raw[pos:nl].split(b" ")
        if len(parts) != 3 or parts[0].decode("ascii") != expected_oid or parts[1] != expected_kind:
            raise GuardError("读取 Git 对象失败。")
        size = int(parts[2])
        start = nl + 1
        end = start + size
        if end + 1 > len(raw) or raw[end:end + 1] != b"\n":
            raise GuardError("读取 Git 对象内容长度异常。")
        objects[expected_oid] = raw[start:end]
        pos = end + 1
    if pos != len(raw):
        raise GuardError("读取 Git 对象存在多余输出。")
    return objects


def read_blob(oid):
    batch_check_objects("blob", [oid], "遇到超过 16 MiB 的 Git 文件对象，请检查暂存列表或待发布历史。")
    return batch_read_objects("blob", [oid])[oid]


def read_object(kind, oid):
    batch_check_objects(kind, [oid], "提交或标签对象超过 16 MiB。")
    return batch_read_objects(kind, [oid])[oid]


def group_oids_into_chunks(oids, sizes):
    chunks = []
    chunk = []
    chunk_bytes = 0
    for oid in oids:
        size = sizes[oid]
        if chunk and (len(chunk) >= MAX_BATCH_FILES or chunk_bytes + size > MAX_BATCH_BYTES):
            chunks.append(chunk)
            chunk = []
            chunk_bytes = 0
        chunk.append(oid)
        chunk_bytes += size
    if chunk:
        chunks.append(chunk)
    return chunks


class BlobBatchReader:
    def __init__(self, oids, sizes):
        self.chunks = group_oids_into_chunks(oids, sizes)
        self.oid_to_chunk = {}
        for chunk_index, chunk in enumerate(self.chunks):
            for oid in chunk:
                self.oid_to_chunk[oid] = chunk_index
        self.loaded_index = None
        self.loaded_blobs = {}

    def get(self, oid):
        if oid in self.loaded_blobs:
            return self.loaded_blobs[oid]
        chunk_index = self.oid_to_chunk.get(oid)
        if chunk_index is None:
            return read_blob(oid)
        if chunk_index != self.loaded_index:
            self.loaded_blobs = batch_read_objects("blob", self.chunks[chunk_index])
            self.loaded_index = chunk_index
        return self.loaded_blobs[oid]


class Scanner:
    def __init__(self, state, show_paths):
        self.state = state
        self.executable = os.fsdecode((state / "gitleaks-path").read_bytes())
        self.show_paths = show_paths
        private_bytes = PRIVATE_WORDS.read_bytes()
        self.words = [normalize(line.strip()).casefold()
                      for line in private_bytes.decode("utf-8-sig").splitlines()
                      if line.strip() and not line.lstrip().startswith("#")]
        raw_emails = git("config", "--local", "--null", "--get-all",
                         "git-guard.publicEmail", optional=True)
        self.public_emails = {
            item.casefold()
            for item in raw_emails.decode("utf-8").split("\x00")
            if item
        }
        review_path = state / "reviewed.jsonl"
        self.reviewed = set()
        if review_path.exists():
            with review_path.open(encoding="ascii") as stream:
                for line in stream:
                    if not line.strip():
                        continue
                    path, oid = json.loads(line)
                    self.reviewed.add((path, oid))
        self.reviewed_findings = set()
        finding_path = state / "reviewed-findings.jsonl"
        if finding_path.exists():
            with finding_path.open(encoding="utf-8") as stream:
                for line in stream:
                    if not line.strip():
                        continue
                    path, oid, rule, reason = json.loads(line)
                    if not OID.fullmatch(oid.encode("ascii")) or not reason.strip():
                        raise GuardError("Invalid reviewed finding record.")
                    self.reviewed_findings.add((path, oid, rule))
        self.cache_path = state / "cache.json"
        self.gitleaks_key, self.file_key = self._compute_cache_keys(private_bytes)
        self.gitleaks_clean = set()
        self.file_clean = set()
        self.cache_dirty = False
        self._load_cache()
        self.seen_files = set()
        self.path_cache = {}
        self.identity_cache = {}
        self.gitleaks_results = {}
        self.pending_gitleaks = {}
        self.pending_gitleaks_bytes = 0
        self.pending_reports = []
        self.results = []
        self.files = 0
        self.commits = 0

    def _compute_cache_keys(self, private_bytes):
        try:
            executable_path = Path(self.executable).resolve(strict=True)
            stat = executable_path.stat()
        except OSError:
            raise GuardError("找不到已配置的 gitleaks，请重新运行 install 或 doctor。") from None
        gitleaks_meta = {
            "version": CACHE_VERSION,
            "executable": str(executable_path),
            "stat": [stat.st_size, stat.st_mtime_ns, stat.st_ino],
            "config": sha256_hex((self.state / "gitleaks-default.toml").read_bytes()),
            "ignore": sha256_hex((self.state / "empty.gitleaksignore").read_bytes()),
            "flags": ["dir", "--ignore-gitleaks-allow", "--max-decode-depth=2"],
        }
        gitleaks_key = sha256_hex(json.dumps(gitleaks_meta, sort_keys=True).encode("utf-8"))
        file_meta = {
            "version": CACHE_VERSION,
            "gitleaks_key": gitleaks_key,
            "script": sha256_hex(Path(__file__).read_bytes()),
            "private_words": sha256_hex(private_bytes),
            "public_emails": sorted(self.public_emails),
        }
        file_key = sha256_hex(json.dumps(file_meta, sort_keys=True).encode("utf-8"))
        return gitleaks_key, file_key

    def _load_cache(self):
        if not self.cache_path.is_file():
            return
        try:
            data = json.loads(self.cache_path.read_text(encoding="ascii"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict) or data.get("version") != CACHE_VERSION:
            return
        if (data.get("gitleaks_key") == self.gitleaks_key
                and isinstance(data.get("gitleaks_clean"), list)):
            self.gitleaks_clean = {
                item for item in data["gitleaks_clean"] if isinstance(item, str)
            }
        if (data.get("file_key") == self.file_key
                and isinstance(data.get("file_clean"), list)):
            self.file_clean = {
                tuple(item) for item in data["file_clean"]
                if (isinstance(item, list) and len(item) == 3
                    and all(isinstance(part, str) for part in item))
            }

    def save_cache(self):
        if not self.cache_dirty:
            return
        payload = json.dumps({
            "version": CACHE_VERSION,
            "gitleaks_key": self.gitleaks_key,
            "gitleaks_clean": sorted(self.gitleaks_clean),
            "file_key": self.file_key,
            "file_clean": [list(item) for item in sorted(self.file_clean)],
        }, ensure_ascii=True, separators=(",", ":")).encode("ascii")
        try:
            write_atomic(self.cache_path, payload, 0o600)
        except OSError:
            pass
        else:
            self.cache_dirty = False

    def email_allowed(self, email):
        return bool(email) and (
            bool(PUBLIC_EMAIL.fullmatch(email)) or email.casefold() in self.public_emails
        )

    def text_rules(self, text):
        findings = {}
        for number, line in enumerate(normalize(text).splitlines(), 1):
            for matches, rule in (
                (HOME_PATH.search(line), "私人绝对路径"),
                (private_ip(line), "私人网络地址"),
                (PHONE.search(line), "疑似中国大陆手机号"),
                (CN_ID.search(line), "疑似中国大陆身份证号"),
                (literal_secret(line), "疑似直接写入的凭据"),
                (any(not self.email_allowed(address) for address in find_emails(line)),
                 "邮箱待确认"),
                (any(word in line.casefold() for word in self.words), "本机私人词库"),
            ):
                if matches:
                    findings.setdefault(rule, number)
        return findings

    def queue_gitleaks(self, text):
        encoded = text.encode("utf-8", "replace")
        digest = sha256_hex(encoded)
        if digest in self.gitleaks_clean:
            self.gitleaks_results[digest] = False
            return digest
        if digest not in self.gitleaks_results and digest not in self.pending_gitleaks:
            if (self.pending_gitleaks
                    and (len(self.pending_gitleaks) >= MAX_BATCH_FILES
                         or self.pending_gitleaks_bytes + len(encoded) > MAX_BATCH_BYTES)):
                self.flush_gitleaks()
            self.pending_gitleaks[digest] = encoded
            self.pending_gitleaks_bytes += len(encoded)
        return digest

    def flush_gitleaks(self):
        if not self.pending_gitleaks:
            return
        leaked = scan_batch_with_gitleaks(self.executable, self.pending_gitleaks, self.state)
        for digest in self.pending_gitleaks:
            failed = digest in leaked
            self.gitleaks_results[digest] = failed
            if not failed:
                self.gitleaks_clean.add(digest)
                self.cache_dirty = True
        self.pending_gitleaks.clear()
        self.pending_gitleaks_bytes = 0

    def report(self, location, findings):
        for rule, line in findings.items():
            suffix = f" 第 {line} 行" if line is not None else ""
            self.results.append(f"{location}{suffix} / {rule}")

    def queue_direct(self, location, findings):
        self.pending_reports.append(("direct", location, findings))

    def scan_text(self, location, text):
        self.pending_reports.append(("text", location, self.text_rules(text),
                                     self.queue_gitleaks(text)))

    def format_file_location(self, prefix, index, path):
        location = f"{prefix} 文件 #{index}"
        if self.show_paths:
            location += " " + json.dumps(path, ensure_ascii=False)
        return location

    def queue_file(self, location, path, oid, mode, blob_reader):
        key = (path, oid, mode)
        base_findings = {}
        if sensitive_filename(path) or path.casefold().endswith("/.config/git-guard/private.txt"):
            base_findings["敏感文件名"] = None
        if path not in self.path_cache:
            self.path_cache[path] = (self.text_rules(path), self.queue_gitleaks(path))
        path_rules, path_digest = self.path_cache[path]
        for rule in path_rules:
            base_findings[f"文件路径含{rule}"] = None
        if mode == "160000":
            base_findings["Git 子模块需要单独审计"] = None
            self.pending_reports.append(("file", location, key, base_findings, path_digest, None))
            return
        data = blob_reader.get(oid)
        text = decode_text(data)
        suffix = Path(path).suffix.casefold()
        opaque = suffix in OPAQUE_SUFFIXES or text is None
        if data.startswith(LFS_HEADER):
            base_findings["Git LFS 对象需要独立门禁"] = None
        if opaque:
            base_findings["附件或导出文件需要本地复核"] = None
        content_digest = None
        if text is not None and (not opaque or suffix in REVIEW_AS_TEXT or mode == "120000"):
            base_findings.update(self.text_rules(text))
            content_digest = self.queue_gitleaks(text)
        self.pending_reports.append(
            ("file", location, key, base_findings, path_digest, content_digest)
        )

    def scan_snapshot(self, records, prefix):
        uncached = []
        needed_oids = []
        for index, (path, oid, mode) in enumerate(records, 1):
            key = (path, oid, mode)
            if key in self.seen_files:
                continue
            self.seen_files.add(key)
            self.files += 1
            if key in self.file_clean:
                continue
            location = self.format_file_location(prefix, index, path)
            uncached.append((location, path, oid, mode))
            if mode != "160000":
                needed_oids.append(oid)
        if not uncached:
            return
        sizes = batch_check_objects(
            "blob", needed_oids,
            "遇到超过 16 MiB 的 Git 文件对象，请检查暂存列表或待发布历史。",
        )
        blob_reader = BlobBatchReader(list(sizes), sizes)
        for location, path, oid, mode in uncached:
            self.queue_file(location, path, oid, mode, blob_reader)

    def _resolve_pending(self):
        self.flush_gitleaks()
        for entry in self.pending_reports:
            kind = entry[0]
            if kind == "direct":
                _, location, findings = entry
                self.report(location, findings)
            elif kind == "text":
                _, location, rules_findings, digest = entry
                findings = dict(rules_findings)
                if self.gitleaks_results.get(digest, True):
                    findings["Gitleaks 凭据"] = None
                self.report(location, findings)
            else:
                _, location, key, base_findings, path_digest, content_digest = entry
                path, oid, _mode = key
                findings = dict(base_findings)
                if path_digest is not None and self.gitleaks_results.get(path_digest, True):
                    findings["文件路径含Gitleaks 凭据"] = None
                if content_digest is not None and self.gitleaks_results.get(content_digest, True):
                    findings["Gitleaks 凭据"] = None
                if not findings:
                    self.file_clean.add(key)
                    self.cache_dirty = True
                else:
                    if "附件或导出文件需要本地复核" in findings and (path, oid) in self.reviewed:
                        del findings["附件或导出文件需要本地复核"]
                    # A manual false-positive review applies only to the exact file version
                    # and named rule. Private-word, sensitive-name and object checks remain mandatory.
                    for rule in REVIEWABLE_RULES.intersection(findings):
                        if (path, oid, rule) in self.reviewed_findings:
                            del findings[rule]
                self.report(location, findings)
        self.pending_reports.clear()

    def finish(self, scope):
        self._resolve_pending()
        self.save_cache()
        summary = f"{scope}，扫描 {self.files} 个文件版本，{self.commits} 个提交"
        if not self.results:
            print(f"[git-guard] PASS {summary}", file=sys.stderr)
            return True
        print(f"[git-guard] FAIL {summary}，发现 {len(self.results)} 项", file=sys.stderr)
        for item in self.results[:40]:
            print(f"  {item}", file=sys.stderr)
        if len(self.results) > 40:
            print("  其余命中已省略。", file=sys.stderr)
        return False


def raw_records(raw):
    items = raw.split(b"\x00")
    for offset in range(0, len(items) - 1, 2):
        _oldmode, mode, _oldoid, oid, _status = items[offset][1:].split()
        yield os.fsdecode(items[offset + 1]), oid.decode("ascii"), mode.decode("ascii")


def staged_records():
    return raw_records(git("diff", "--cached", "--raw", "-z", "--no-abbrev",
                           "--no-renames", "--diff-filter=AMT", "--"))


def local_config(name):
    value = git("config", "--local", "--get", name, optional=True)
    return value.decode("utf-8", "replace").strip()


def review_path(root, configured, prefixes):
    if configured:
        path = Path(configured)
        if path.is_absolute():
            raise GuardError(f"{configured} 必须是仓库内的相对路径。")
        path = (root / path).resolve()
        try:
            path.relative_to(root.resolve())
        except ValueError:
            raise GuardError(f"{configured} 必须位于仓库根目录内。") from None
        return [path] if path.is_file() else []
    return sorted(
        (path for path in root.iterdir()
         if path.is_file() and any(path.name.casefold().startswith(prefix)
                                   for prefix in prefixes)),
        key=lambda path: path.name.casefold(),
    )


def review_document(root, label, config_name, prefixes, question, input_stream):
    candidates = review_path(root, local_config(config_name), prefixes)
    if candidates:
        names = ", ".join(path.relative_to(root).as_posix() for path in candidates)
        prompt = f"已找到{label} {names}。{question} [y/N] "
    else:
        prompt = f"未找到{label}候选文件。{question} [y/N] "
    print(prompt, end="", file=sys.stderr, flush=True)
    answer = input_stream.readline()
    return answer.strip().casefold() in {"y", "yes"}


def run_commit_review():
    mode = local_config("git-guard.commitReview").casefold() or "off"
    if mode not in COMMIT_REVIEW_MODES:
        values = ", ".join(sorted(COMMIT_REVIEW_MODES))
        raise GuardError(f"git-guard.commitReview 必须是 {values} 之一。")
    if mode == "off":
        return True
    input_stream = None
    close_input = False
    if sys.stdin.isatty():
        input_stream = sys.stdin
    else:
        try:
            input_stream = open("/dev/tty", encoding="utf-8")
            close_input = True
        except OSError:
            pass
    if input_stream is None or not sys.stderr.isatty():
        if mode == "ask":
            print("[git-guard] INFO 当前提交没有交互终端，已跳过文档确认。", file=sys.stderr)
            return True
        raise GuardError("git-guard.commitReview=on 需要交互终端确认 CHANGELOG 和 README。")
    try:
        root = git_path("--show-toplevel")
        changelog_ok = review_document(
            root, "变更日志", "git-guard.changelog", CHANGELOG_PREFIXES,
            "是否已检查，并在需要时更新？", input_stream,
        )
        readme_ok = review_document(
            root, "README", "git-guard.readme", ("readme",),
            "是否已 review，并在需要时更新？", input_stream,
        )
        if changelog_ok and readme_ok:
            print("[git-guard] PASS 已完成变更日志和 README 确认。", file=sys.stderr)
            return True
        print("[git-guard] FAIL 请完成变更日志和 README 确认后再提交。", file=sys.stderr)
        return False
    finally:
        if close_input:
            input_stream.close()


def scan_staged(scanner, identity, commit_review=False):
    scanner.scan_snapshot(staged_records(), "暂存区")
    if identity:
        for role in ("AUTHOR", "COMMITTER"):
            value = git("var", f"GIT_{role}_IDENT").decode("utf-8", "replace")
            scan_identity(scanner, role, value)
    passed = scanner.finish("提交前")
    if passed and commit_review:
        return run_commit_review()
    return passed


def scan_identity(scanner, label, value):
    matched = re.search(r"^(.+) <([^<>]*)> \d+ [+-]\d{4}\s*$", value)
    if not matched:
        scanner.queue_direct(label, {"无法读取 Git 身份": None})
        return
    name, email = matched.groups()
    identity = f"{name} <{email}>"
    if identity not in scanner.identity_cache:
        scanner.identity_cache[identity] = (
            scanner.text_rules(identity),
            scanner.queue_gitleaks(identity),
        )
    rules_findings, digest = scanner.identity_cache[identity]
    scanner.pending_reports.append(("text", label, rules_findings, digest))
    if not EMAIL.fullmatch(email) and not scanner.email_allowed(email):
        scanner.queue_direct(label, {"提交邮箱待确认": None})


def scan_message(scanner, path):
    data = Path(path).read_bytes()
    text = decode_text(data)
    if text is None or len(data) > MAX_BYTES:
        raise GuardError("无法读取提交说明。")
    # Git may append an annotated status or diff in the editor buffer.
    # Scanning the buffer too avoids missing a line under non-default cleanup settings.
    scanner.scan_text("提交说明", text)
    return scanner.finish("提交说明")


def review_file(scanner, filename, revision):
    absolute = Path(os.path.abspath(filename))
    root = git_path("--show-toplevel")
    try:
        path = absolute.relative_to(root).as_posix()
    except ValueError:
        raise GuardError("请指定当前仓库内的已暂存文件。") from None
    if revision:
        commit = git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}")
        raw = git("ls-tree", "-z", commit.strip().decode("ascii"), "--", path)
    else:
        raw = git("ls-files", "--stage", "-z", "--", path)
    entries = raw.rstrip(b"\x00").split(b"\x00") if raw else []
    if len(entries) != 1:
        raise GuardError("未在指定提交或暂存区找到唯一的文件。")
    metadata, actual_path = entries[0].split(b"\t", 1)
    if revision:
        mode, kind, oid = metadata.split()
        is_blob = kind == b"blob"
    else:
        mode, oid, stage = metadata.split()
        is_blob = stage == b"0"
    if not is_blob or mode not in (b"100644", b"100755") or os.fsdecode(actual_path) != path:
        raise GuardError("复核命令只接受普通文件。")
    oid = oid.decode("ascii")
    data = read_blob(oid)
    if data.startswith(LFS_HEADER):
        raise GuardError("Git LFS 指针无法用普通附件复核。")
    if Path(path).suffix.casefold() not in OPAQUE_SUFFIXES and decode_text(data) is not None:
        raise GuardError("这个文件使用普通文本扫描。")
    if absolute.is_symlink() or not absolute.is_file() or absolute.read_bytes() != data:
        raise GuardError("手头文件与指定 Git 版本不同，请先核对要复核的那个版本。")
    if (path, oid) in scanner.reviewed:
        print("[git-guard] 已记录相同文件版本的人工复核。")
        return
    line = json.dumps([path, oid], ensure_ascii=True).encode("ascii") + b"\n"
    descriptor = os.open(scanner.state / "reviewed.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(descriptor, "ab") as output:
        output.write(line)
    print("[git-guard] 已记录指定附件版本的人工复核。")


def batch_diff_trees(commits, parents_by_commit):
    records_by_commit = {oid: [] for oid in commits}
    if not commits:
        return records_by_commit
    lines = [
        f"{oid} {parents_by_commit[oid][0]}" if parents_by_commit[oid] else oid
        for oid in commits
    ]
    raw = git(
        "diff-tree", "--stdin", "--root", "-r", "--raw", "-z",
        "--no-abbrev", "--no-renames", "--diff-filter=AMT",
        data=("\n".join(lines) + "\n").encode("ascii"),
    )
    items = raw.split(b"\x00")
    offset = 0
    current = None
    while offset < len(items):
        token = items[offset]
        if not token:
            offset += 1
            continue
        if token.startswith(b":"):
            if current is None or offset + 1 >= len(items):
                raise GuardError("解析 Git 提交差异输出失败。")
            _oldmode, mode, _oldoid, oid, _status = token[1:].split()
            path = os.fsdecode(items[offset + 1])
            records_by_commit[current].append((path, oid.decode("ascii"), mode.decode("ascii")))
            offset += 2
        else:
            commit_oid = token.split(b" ", 1)[0].decode("ascii")
            if commit_oid not in records_by_commit:
                raise GuardError("解析 Git 提交差异输出失败。")
            current = commit_oid
            offset += 1
    return records_by_commit


def peel_target(scanner, target):
    depth = 0
    while git("cat-file", "-t", target).strip() == b"tag":
        depth += 1
        if depth > 32:
            raise GuardError("嵌套标签过深。")
        raw = read_object("tag", target)
        header, _separator, message = raw.partition(b"\n\n")
        lines = header.splitlines()
        first = lines[0].removeprefix(b"object ")
        if not OID.fullmatch(first):
            raise GuardError("无法读取标签所指向的 Git 对象。")
        for line in lines[2:]:
            if line.startswith(b"tagger "):
                scan_identity(scanner, "标签作者", line[7:].decode("utf-8", "replace"))
            if line.startswith(b"tag "):
                scanner.scan_text("标签名", line[4:].decode("utf-8", "replace"))
        text = decode_text(message)
        if text is None:
            raise GuardError("无法读取标签说明。")
        scanner.scan_text("标签说明", text)
        target = first.decode("ascii")
    if git("cat-file", "-t", target).strip() != b"commit":
        raise GuardError("推送引用指向了非提交对象，需要单独审计。")
    return target


def scan_history(scanner, targets):
    if targets:
        if git("rev-parse", "--is-shallow-repository").strip() == b"true":
            raise GuardError("浅克隆缺少历史，请先补齐历史后再审查推送。")
        if git_path("--git-path", "info/grafts").exists():
            raise GuardError("仓库使用了 grafts，历史需要单独审计。")
        tips = sorted({peel_target(scanner, target) for target in targets})
        revisions = ("\n".join(tips) + "\n").encode("ascii")
        commit_oids = [
            line.decode("ascii")
            for line in git("rev-list", "--topo-order", "--reverse", "--stdin",
                            data=revisions).splitlines()
        ]
        commit_sizes = batch_check_objects("commit", commit_oids, "提交或标签对象超过 16 MiB。")
        commit_meta = {}
        parents_by_commit = {}
        for chunk in group_oids_into_chunks(commit_oids, commit_sizes):
            raw_commits = batch_read_objects("commit", chunk)
            for oid in chunk:
                header, _separator, message = raw_commits[oid].partition(b"\n\n")
                parents = []
                identities = []
                for line in header.splitlines():
                    key, _separator, value = line.partition(b" ")
                    if key == b"parent":
                        parents.append(value.decode("ascii"))
                    if key in (b"author", b"committer"):
                        identities.append((key.decode("ascii"), value.decode("utf-8", "replace")))
                text = decode_text(message)
                if text is None:
                    raise GuardError("遇到无法读取的历史提交说明。")
                parents_by_commit[oid] = parents
                commit_meta[oid] = (identities, text)
        records_by_commit = batch_diff_trees(commit_oids, parents_by_commit)
        commit_work = []
        needed_oids = []
        for oid in commit_oids:
            location = f"提交 {oid[:12]}"
            uncached = []
            for index, (path, blob_oid, mode) in enumerate(records_by_commit[oid], 1):
                key = (path, blob_oid, mode)
                if key in scanner.seen_files:
                    continue
                scanner.seen_files.add(key)
                scanner.files += 1
                if key in scanner.file_clean:
                    continue
                file_location = scanner.format_file_location(location, index, path)
                uncached.append((file_location, path, blob_oid, mode))
                if mode != "160000":
                    needed_oids.append(blob_oid)
            commit_work.append((oid, location, uncached))
        blob_sizes = batch_check_objects(
            "blob", needed_oids,
            "遇到超过 16 MiB 的 Git 文件对象，请检查暂存列表或待发布历史。",
        )
        blob_reader = BlobBatchReader(list(blob_sizes), blob_sizes)
        for oid, location, uncached in commit_work:
            identities, text = commit_meta[oid]
            for role, value in identities:
                scan_identity(scanner, f"{location} {role}", value)
            scanner.scan_text(f"{location} 说明", text)
            for file_location, path, blob_oid, mode in uncached:
                scanner.queue_file(file_location, path, blob_oid, mode, blob_reader)
            scanner.commits += 1
    return scanner.finish("推送历史")


def scan_push(scanner):
    targets = []
    for line in sys.stdin.buffer:
        stripped = line.rstrip(b"\r\n")
        if not stripped:
            continue
        _local, oid, remote, _old = stripped.split(b" ")
        if not OID.fullmatch(oid):
            raise GuardError("无法读取待推送引用。")
        if oid.strip(b"0"):
            scanner.scan_text("目标分支或标签名", os.fsdecode(remote))
            targets.append(oid.decode("ascii"))
    return scan_history(scanner, targets)


def main():
    if sys.version_info < (3, 9):
        print("[git-guard] FAIL 请安装 Python 3.9 或更新版。", file=sys.stderr)
        return 1
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=f"git-guard {GUARD_VERSION}")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="check Git, Python and Gitleaks")
    for name in ("install", "doctor"):
        command = commands.add_parser(name)
        command.add_argument("--existing-hooks", action="store_true",
                             help="prepare or check entry points for integration with existing hooks")
    upgrade = commands.add_parser("upgrade", help="update the template to a release and reinstall")
    upgrade.add_argument("--check", action="store_true",
                         help="only report local, installed and latest versions")
    upgrade.add_argument("--version", dest="target_version", metavar="X.Y.Z",
                         help="release version to apply instead of the latest one")
    upgrade.add_argument("--source", metavar="PATH_OR_URL",
                         help="template repository path or Git URL")
    upgrade.add_argument("--all", metavar="DIRECTORY",
                         help="upgrade every repository with a gate below this directory")
    upgrade.add_argument("--force", action="store_true",
                         help="overwrite locally modified files and allow downgrades")
    upgrade.add_argument("--dry-run", action="store_true", help="report without writing")
    upgrade.add_argument("--no-install", action="store_true",
                         help="update files without reinstalling the gate")
    staged = commands.add_parser("staged")
    staged.add_argument("--identity", action="store_true")
    staged.add_argument("--commit-review", action="store_true", help=argparse.SUPPRESS)
    staged.add_argument("--show-paths", action="store_true")
    message = commands.add_parser("message")
    message.add_argument("path")
    review = commands.add_parser("review-file")
    review.add_argument("path")
    review.add_argument("--commit")
    push = commands.add_parser("push")
    push.add_argument("remote_arguments", nargs="*")
    history = commands.add_parser("history")
    history.add_argument("revision", nargs="?", default="HEAD")
    history.add_argument("--show-paths", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "check":
            prerequisites()
            return 0
        if args.command in ("install", "doctor"):
            {"install": install, "doctor": doctor}[args.command](args.existing_hooks)
            return 0
        if args.command == "upgrade":
            return upgrade_command(args)
        state, _hooks = repository_paths()
        scanner = Scanner(state, getattr(args, "show_paths", False))
        if args.command == "staged":
            return 0 if scan_staged(scanner, args.identity, args.commit_review) else 1
        if args.command == "message":
            return 0 if scan_message(scanner, args.path) else 1
        if args.command == "review-file":
            review_file(scanner, args.path, args.commit)
            return 0
        if args.command == "history":
            target = git("rev-parse", "--verify", "--end-of-options", args.revision).strip()
            return 0 if scan_history(scanner, [target.decode("ascii")]) else 1
        return 0 if scan_push(scanner) else 1
    except GuardError as error:
        print(f"[git-guard] FAIL {error}", file=sys.stderr)
    except (OSError, ValueError, TimeoutError, subprocess.TimeoutExpired):
        print("[git-guard] FAIL 读取门禁配置、Git 对象或运行扫描器时出错，请先运行 doctor。",
              file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
