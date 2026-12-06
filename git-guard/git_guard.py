#!/usr/bin/env python3
"""Install and run a local Git commit and push guard."""

import argparse
from concurrent.futures import ThreadPoolExecutor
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
    "pre-commit": "staged --identity",
    "pre-merge-commit": "staged --identity",
    "pre-applypatch": "staged --identity",
    "commit-msg": "message",
    "applypatch-msg": "message",
    "pre-push": "push",
}
MAX_BYTES = 16 * 1024 * 1024
PRIVATE_DIR = Path.home() / ".config" / "git-guard"
PRIVATE_WORDS = PRIVATE_DIR / "private.txt"
EMAIL = re.compile(r"[\w.!#$%&'*+/=?^\x60{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}", re.I)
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
FILE_STEMS = frozenset((
    ".netrc", "_netrc", ".git-credentials", "id_rsa", "id_ed25519", "id_ecdsa",
    "id_dsa", "credentials.json", "secrets.json", "blocklist.txt",
))
ENV_EXAMPLES = frozenset((".env.example", ".env.sample", ".env.template"))
LFS_HEADER = b"version https://git-lfs.github.com/spec/v1"
OID = re.compile(rb"(?:[0-9a-f]{40}|[0-9a-f]{64})")


class GuardError(Exception):
    pass


def git(*arguments, data=None, optional=False):
    env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1", GIT_LITERAL_PATHSPECS="1")
    result = subprocess.run(
        ["git", *arguments], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=env, check=False,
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
          f"Python {sys.version_info.major}.{sys.version_info.minor} / Gitleaks {scanner_version}")
    return scanner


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
        if path.is_symlink() or (path.exists() and path.read_bytes() != expected):
            raise GuardError(f"已有 {path.name} Hook。请让仓库维护者合并 Hook。")
    PRIVATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    hooks.mkdir(parents=True, exist_ok=True)
    write_atomic(state / "gitleaks-default.toml", b"[extend]\nuseDefault = true\n", 0o600)
    write_atomic(state / "empty.gitleaksignore", b"", 0o600)
    if not scan_with_gitleaks(scanner, b"git guard baseline\n", state):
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


def scan_with_gitleaks(executable, data, cwd):
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("GITLEAKS_")}
    result = subprocess.run(
        [executable, "stdin", "--config", str(cwd / "gitleaks-default.toml"),
         "--gitleaks-ignore-path", str(cwd / "empty.gitleaksignore"),
         "--ignore-gitleaks-allow", "--redact=100", "--no-banner", "--exit-code", "9",
         "--max-decode-depth", "2"],
        input=data, cwd=cwd, env=env, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=90, check=False,
    )
    if result.returncode not in (0, 9):
        raise GuardError("Gitleaks 扫描失败。请检查安装状态与可执行文件版本。")
    return result.returncode == 0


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
            raise GuardError(f"{name} Hook 校验失败，请用安装时的 Python 检查。")
    guard = Scanner(state, False)
    if not scan_with_gitleaks(guard.executable, b"git guard baseline\n", state):
        raise GuardError("Gitleaks 的基础测试返回了意外匹配。")
    if existing_hooks:
        print("[git-guard] PASS 本地检查入口可运行。现有 Hook 的接入状态需实测。")
    else:
        print(f"[git-guard] PASS 已安装 {len(HOOKS)} 个 Hook，Gitleaks 可运行，私人词库可读取。")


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


class Scanner:
    def __init__(self, state, show_paths):
        self.state = state
        self.executable = os.fsdecode((state / "gitleaks-path").read_bytes())
        self.show_paths = show_paths
        self.words = [normalize(line.strip()).casefold()
                      for line in PRIVATE_WORDS.read_text(encoding="utf-8-sig").splitlines()
                      if line.strip() and not line.lstrip().startswith("#")]
        self.public_emails = set(
            git("config", "--local", "--null", "--get-all", "git-guard.publicEmail", optional=True)
            .decode("utf-8").strip("\x00").casefold().split("\x00")
        )
        review_path = state / "reviewed.jsonl"
        self.reviewed = set()
        if review_path.exists():
            with review_path.open(encoding="ascii") as stream:
                for line in stream:
                    path, oid = json.loads(line)
                    self.reviewed.add((path, oid))
        self.reviewed_findings = set()
        finding_path = state / "reviewed-findings.jsonl"
        if finding_path.exists():
            with finding_path.open(encoding="utf-8") as stream:
                for line in stream:
                    path, oid, rule, reason = json.loads(line)
                    if not OID.fullmatch(oid.encode("ascii")) or not reason.strip():
                        raise GuardError("Invalid reviewed finding record.")
                    self.reviewed_findings.add((path, oid, rule))
        self.file_results = {}
        self.path_results = {}
        self.identity_results = {}
        self.results = []
        self.files = 0
        self.commits = 0

    def email_allowed(self, email):
        return PUBLIC_EMAIL.fullmatch(email) or email.casefold() in self.public_emails

    def text_rules(self, text):
        findings = {}
        for number, line in enumerate(normalize(text).splitlines(), 1):
            for matches, rule in (
                (HOME_PATH.search(line), "私人绝对路径"),
                (private_ip(line), "私人网络地址"),
                (PHONE.search(line), "疑似中国大陆手机号"),
                (CN_ID.search(line), "疑似中国大陆身份证号"),
                (literal_secret(line), "疑似直接写入的凭据"),
                (any(not self.email_allowed(m.group().lstrip("`")) for m in EMAIL.finditer(line)),
                 "邮箱待确认"),
                (any(word in line.casefold() for word in self.words), "本机私人词库"),
            ):
                if matches:
                    findings.setdefault(rule, number)
        return findings

    def text_findings(self, text):
        findings = self.text_rules(text)
        if not scan_with_gitleaks(self.executable, text.encode("utf-8", "replace"), self.state):
            findings["Gitleaks 凭据"] = None
        return findings

    def report(self, location, findings):
        for rule, line in findings.items():
            suffix = f" 第 {line} 行" if line is not None else ""
            self.results.append(f"{location}{suffix} / {rule}")

    def scan_text(self, location, text):
        self.report(location, self.text_findings(text))

    def scan_snapshot(self, records, prefix):
        pending = []
        seen = set(self.file_results)
        for index, (path, oid, mode) in enumerate(records, 1):
            key = (path, oid, mode)
            if key in seen:
                continue
            seen.add(key)
            location = f"{prefix} 文件 #{index}"
            if self.show_paths:
                location += " " + json.dumps(path, ensure_ascii=False)
            pending.append((key, location))
        if not pending:
            return
        # Independent files can be scanned concurrently; collect in Git order.
        with ThreadPoolExecutor(max_workers=min(4, len(pending))) as executor:
            futures = [executor.submit(self.inspect_file, *key) for key, _ in pending]
            for (key, location), future in zip(pending, futures):
                findings = future.result()
                self.file_results[key] = findings
                self.files += 1
                self.report(location, findings)

    def inspect_file(self, path, oid, mode):
        findings = {}
        if sensitive_filename(path) or path.casefold().endswith("/.config/git-guard/private.txt"):
            findings["敏感文件名"] = None
        if path not in self.path_results:
            self.path_results[path] = self.text_findings(path)
        for rule in self.path_results[path]:
            findings[f"文件路径含{rule}"] = None
        if mode == "160000":
            findings["Git 子模块需要单独审计"] = None
            return findings
        data = read_blob(oid)
        text = decode_text(data)
        suffix = Path(path).suffix.casefold()
        opaque = suffix in OPAQUE_SUFFIXES or text is None
        if data.startswith(LFS_HEADER):
            findings["Git LFS 对象需要独立门禁"] = None
        if opaque and (path, oid) not in self.reviewed:
            findings["附件或导出文件需要本地复核"] = None
        if text is not None and (not opaque or suffix in REVIEW_AS_TEXT or mode == "120000"):
            findings.update(self.text_findings(text))
        # A manual false-positive review applies only to the exact file version
        # and named rule. Private-word, sensitive-name and object checks remain mandatory.
        reviewable = {
            "私人绝对路径", "疑似直接写入的凭据", "Gitleaks 凭据",
            "疑似中国大陆手机号", "邮箱待确认", "文件路径含邮箱待确认",
        }
        for rule in reviewable.intersection(findings):
            if (path, oid, rule) in self.reviewed_findings:
                del findings[rule]
        return findings

    def finish(self, scope):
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


def read_blob(oid):
    if int(git("cat-file", "-s", oid)) > MAX_BYTES:
        raise GuardError("遇到超过 16 MiB 的 Git 文件对象，请检查暂存列表或待发布历史。")
    return git("cat-file", "blob", oid)


def raw_records(raw):
    items = raw.split(b"\x00")
    for offset in range(0, len(items) - 1, 2):
        _oldmode, mode, _oldoid, oid, _status = items[offset][1:].split()
        yield os.fsdecode(items[offset + 1]), oid.decode("ascii"), mode.decode("ascii")


def staged_records():
    return raw_records(git("diff", "--cached", "--raw", "-z", "--no-abbrev",
                           "--no-renames", "--diff-filter=AMT", "--"))


def scan_staged(scanner, identity):
    scanner.scan_snapshot(staged_records(), "暂存区")
    if identity:
        for role in ("AUTHOR", "COMMITTER"):
            value = git("var", f"GIT_{role}_IDENT").decode("utf-8", "replace")
            scan_identity(scanner, role, value)
    return scanner.finish("提交前")


def scan_identity(scanner, label, value):
    matched = re.search(r"^(.+) <([^<>]*)> \d+ [+-]\d{4}\s*$", value)
    if not matched:
        scanner.report(label, {"无法读取 Git 身份": None})
        return
    name, email = matched.groups()
    identity = f"{name} <{email}>"
    if identity not in scanner.identity_results:
        scanner.identity_results[identity] = scanner.text_findings(identity)
    scanner.report(label, scanner.identity_results[identity])
    if not EMAIL.fullmatch(email) and not scanner.email_allowed(email):
        scanner.report(label, {"提交邮箱待确认": None})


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


def read_object(kind, oid):
    if int(git("cat-file", "-s", oid)) > MAX_BYTES:
        raise GuardError("提交或标签对象超过 16 MiB。")
    return git("cat-file", kind, oid)


def scan_commit(scanner, oid):
    location = f"提交 {oid[:12]}"
    header, _separator, message = read_object("commit", oid).partition(b"\n\n")
    parents = []
    for line in header.splitlines():
        key, _separator, value = line.partition(b" ")
        if key == b"parent":
            parents.append(value.decode("ascii"))
        if key in (b"author", b"committer"):
            scan_identity(scanner, f"{location} {key.decode()}", value.decode("utf-8", "replace"))
    text = decode_text(message)
    if text is None:
        raise GuardError("遇到无法读取的历史提交说明。")
    scanner.scan_text(f"{location} 说明", text)
    revision = [parents[0], oid] if parents else ["--root", oid]
    records = raw_records(git("diff-tree", "--no-commit-id", "-r", "--raw", "-z",
                              "--no-abbrev", "--no-renames", "--diff-filter=AMT", *revision))
    scanner.scan_snapshot(records, location)
    scanner.commits += 1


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
        for oid in git("rev-list", "--topo-order", "--reverse", "--stdin", data=revisions).splitlines():
            scan_commit(scanner, oid.decode("ascii"))
    return scanner.finish("推送历史")


def scan_push(scanner):
    targets = []
    for line in sys.stdin.buffer:
        _local, oid, remote, _old = line.rstrip(b"\n").split(b" ")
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
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="check Git, Python and Gitleaks")
    for name in ("install", "doctor"):
        command = commands.add_parser(name)
        command.add_argument("--existing-hooks", action="store_true",
                             help="prepare or check entry points for integration with existing hooks")
    staged = commands.add_parser("staged")
    staged.add_argument("--identity", action="store_true")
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
        state, _hooks = repository_paths()
        scanner = Scanner(state, getattr(args, "show_paths", False))
        if args.command == "staged":
            return 0 if scan_staged(scanner, args.identity) else 1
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
