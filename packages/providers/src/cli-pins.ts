import { cliVersionAtLeast } from "./plans";

/**
 * The one way a computer gets its coding CLIs (ADR 0228 §6): pure data, served by the server to every runner
 * (`clis.pins`, `CLI_COPIES_PROTOCOL`) and built into the runner for an older server or none. For each CLI, one
 * version and each system's build at the vendor's own address, with the vendor's hash of it (or, where the vendor
 * publishes none, the one we took when pinning it). A runner runs the person's own copy at this version or newer;
 * otherwise it fetches this build on demand, checks the hash, keeps it in its own folder and runs that one, never
 * touching the person's. `scripts/cli-pins.ts` rewrites the list from the vendors' latest stable releases (the
 * `cli-pins` workflow says daily, in one issue, when it is behind).
 */
/**
 * The seven coding CLIs, and Git for Windows' portable build (`git`), which Claude Code needs on Windows for its shell
 * (Git Bash) and the runner fetches like a CLI there.
 */
export type PinCli = "claude" | "codex" | "cursor" | "opencode" | "grok" | "antigravity" | "devin" | "git";

export const PIN_CLIS: readonly PinCli[] = [
  "claude",
  "codex",
  "cursor",
  "opencode",
  "grok",
  "antigravity",
  "devin",
  "git",
];

/** A system the runner fetches for: `<os>-<cpu>`, `-musl` on a Linux with musl's libc. */
export type PinPlatform =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-x64"
  | "linux-arm64"
  | "linux-x64-musl"
  | "linux-arm64-musl"
  | "win32-x64"
  | "win32-arm64";

export const PIN_PLATFORMS: readonly PinPlatform[] = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
  "win32-x64",
  "win32-arm64",
];

export interface CliBuild {
  /** The vendor's own https address of this build. */
  url: string;
  hash: { algorithm: "sha256" | "sha512"; value: string };
  /** `file`: the download is the program itself; else an archive unpacked into the copy's folder. */
  archive: "file" | "tar.gz" | "zip";
  /** Leading folders dropped while unpacking (a package whose files sit under one top folder). */
  strip?: number;
  /** The program, relative to the copy's folder (the file's own name for `file`). */
  executable: string;
  /**
   * Files the program is started with, before its own arguments, relative to the copy's folder: Cursor's Windows
   * package is `node.exe` and its `index.js` (its `.cmd` launcher goes through cmd.exe and PowerShell, whose command
   * line is too short for a prompt and requotes it).
   */
  launch?: string[];
  /**
   * The program is made from this file of the package after unpacking (a copy): MinGit ships GNU bash as
   * `usr/bin/sh.exe` only, and bash started as `sh` runs in POSIX mode.
   */
  from?: string;
}

export interface CliPin {
  version: string;
  builds: Partial<Record<PinPlatform, CliBuild>>;
}

export type CliPins = Record<PinCli, CliPin>;

/**
 * What keeps each CLI from updating itself while the runner runs it, set on every process the runner starts: a copy
 * that replaced itself mid-turn would no longer be the one checked, and the person's own updates through its own
 * updater, outside agentes.chat.
 */
export const CLI_NO_SELF_UPDATE: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  GROK_DISABLE_AUTOUPDATER: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};

const sha256 = (value: string) => ({ algorithm: "sha256" as const, value });
const sha512 = (value: string) => ({ algorithm: "sha512" as const, value });

/**
 * Sources: Claude Code's `manifest.json` per version (sha256, what its installer checks); Codex's release
 * `codex-package_SHA256SUMS` (its Linux packages are musl builds, run on any libc); OpenCode's release assets' sha256;
 * Cursor's and Grok's builds, which come with no published hash, hashed when pinned; the Antigravity CLI's manifests
 * per platform, the ones its installers read (sha512); the Devin CLI's `manifest.json`, the one its installer reads
 * (sha256); MinGit's release assets' sha256. Six of the seven have a build for Windows (ADR 0228 §6); the Devin CLI's
 * Windows builds are left out, since there it doesn't read an account's folder as its home (ADR 0253), and a computer
 * brain with no build for a system doesn't run there (`brainRunsOn`). No build: the runner can't fetch that CLI there
 * and the apps say so (`cli_outdated`, `not_installed`).
 */
export const CLI_PINS: CliPins = {
  claude: {
    version: "2.1.325",
    builds: {
      "darwin-arm64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/darwin-arm64/claude",
        hash: sha256("84590fefe6338be9087f5814b61f9a54c5f21524163a4c127cb5a808e31009f2"),
        archive: "file",
        executable: "claude",
      },
      "darwin-x64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/darwin-x64/claude",
        hash: sha256("af9760c59f947044e2a0d5072343de563f31efb68bd18ccee4f43c5240570de7"),
        archive: "file",
        executable: "claude",
      },
      "linux-x64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/linux-x64/claude",
        hash: sha256("0dc4f4a9a165fc60746d7ae8489712e5fc352f1e7ad4eb22e7141bd0812eb0cf"),
        archive: "file",
        executable: "claude",
      },
      "linux-arm64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/linux-arm64/claude",
        hash: sha256("7b6e484b1989a5a14a4b354709ccc8672518a3ec5b9ccd7981fc6254327fde67"),
        archive: "file",
        executable: "claude",
      },
      "linux-x64-musl": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/linux-x64-musl/claude",
        hash: sha256("a5e3bd36dce97db0429705aa5c3573eea346a77938a89104b9c28fce409b20cd"),
        archive: "file",
        executable: "claude",
      },
      "linux-arm64-musl": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/linux-arm64-musl/claude",
        hash: sha256("14dc17cd958f62d82fb2ff6276368fc611a88be303e0ae1a8cca580495964efe"),
        archive: "file",
        executable: "claude",
      },
      "win32-x64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/win32-x64/claude.exe",
        hash: sha256("87e0cb6ae0f4775da388cd3043f4d8097ef961dcddbf55fe90bc61ffc3f57a30"),
        archive: "file",
        executable: "claude.exe",
      },
      "win32-arm64": {
        url: "https://downloads.claude.ai/claude-code-releases/2.1.325/win32-arm64/claude.exe",
        hash: sha256("45c1d546a0048dcdde3433ada6c10f7f23bd71a96868b9d75e28f1ac266f1a25"),
        archive: "file",
        executable: "claude.exe",
      },
    },
  },
  codex: {
    version: "0.177.3",
    builds: {
      "darwin-arm64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-aarch64-apple-darwin.tar.gz",
        hash: sha256("5cd7fc4752b7f9043fcbbf006ebe3bc733c7171ee5cdbf116fd43df1949b9736"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "darwin-x64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-x86_64-apple-darwin.tar.gz",
        hash: sha256("40db519595fe38ed193029cbb00d49234d612f4a661cb53e6678db6d4e93a389"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "linux-x64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-x86_64-unknown-linux-musl.tar.gz",
        hash: sha256("385ad23ba6e5c83fecd3dba8e01f03b1aa3f86d183e0828a0e7af8699f0db850"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "linux-x64-musl": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-x86_64-unknown-linux-musl.tar.gz",
        hash: sha256("385ad23ba6e5c83fecd3dba8e01f03b1aa3f86d183e0828a0e7af8699f0db850"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "linux-arm64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-aarch64-unknown-linux-musl.tar.gz",
        hash: sha256("a2cc80cb84f729216d0c52304acb358cde6f0899b15306bbc81e995ecee55002"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "linux-arm64-musl": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-aarch64-unknown-linux-musl.tar.gz",
        hash: sha256("a2cc80cb84f729216d0c52304acb358cde6f0899b15306bbc81e995ecee55002"),
        archive: "tar.gz",
        executable: "bin/codex",
      },
      "win32-x64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-x86_64-pc-windows-msvc.tar.gz",
        hash: sha256("e3998128143b607e284d83064d700ed927c6993615d0124207054b93928a64db"),
        archive: "tar.gz",
        executable: "bin/codex.exe",
      },
      "win32-arm64": {
        url: "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-aarch64-pc-windows-msvc.tar.gz",
        hash: sha256("1c18df80213e31280a230e0e99025e48bc4036d7c26d1a25043cb8626855ba9c"),
        archive: "tar.gz",
        executable: "bin/codex.exe",
      },
    },
  },
  cursor: {
    version: "2026.11.22-e9042b2",
    builds: {
      "darwin-arm64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/darwin/arm64/agent-cli-package.tar.gz",
        hash: sha256("92f39e448218897538bd801cdb01d69106ab37a86aaf3dc0e6b55159c79b75e2"),
        archive: "tar.gz",
        strip: 1,
        executable: "cursor-agent",
      },
      "darwin-x64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/darwin/x64/agent-cli-package.tar.gz",
        hash: sha256("16cc7314128243b24d74575cae5f7e1a215656d48115d55084e2d6725ef7c542"),
        archive: "tar.gz",
        strip: 1,
        executable: "cursor-agent",
      },
      "linux-x64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/x64/agent-cli-package.tar.gz",
        hash: sha256("7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3"),
        archive: "tar.gz",
        strip: 1,
        executable: "cursor-agent",
      },
      "linux-arm64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/arm64/agent-cli-package.tar.gz",
        hash: sha256("7b7dd0020fb9a2a9e1e7e3f39e2f9f512d1dd9577174ecda8aa82ac31dbc9565"),
        archive: "tar.gz",
        strip: 1,
        executable: "cursor-agent",
      },
      // Its Windows installer's package (cursor.com/install?win32=true): Node and the CLI under one folder.
      "win32-x64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/windows/x64/agent-cli-package.zip",
        hash: sha256("4bf0afdadaa41c2cb58508cb50984656a35b9d494fc92944ed1132a8a067086f"),
        archive: "zip",
        strip: 1,
        executable: "node.exe",
        launch: ["index.js"],
      },
      "win32-arm64": {
        url: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/windows/arm64/agent-cli-package.zip",
        hash: sha256("e920523e611c8568a9b137e0e156861d5f6a5781a58a782f0025c311b3093d7f"),
        archive: "zip",
        strip: 1,
        executable: "node.exe",
        launch: ["index.js"],
      },
    },
  },
  opencode: {
    version: "2.4.1",
    builds: {
      "darwin-arm64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-darwin-arm64.zip",
        hash: sha256("95a101eda95108478f1db43cff8fcbd4811f6c0e79af1e167301843c6a48d731"),
        archive: "zip",
        executable: "opencode",
      },
      "darwin-x64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-darwin-x64.zip",
        hash: sha256("a7a4c758a32488138531ab2d82be86e2a1438c35c017664f83daa1d5b63bb82c"),
        archive: "zip",
        executable: "opencode",
      },
      "linux-x64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-linux-x64.tar.gz",
        hash: sha256("9ddd18e3faf64eaeccf6a0fcbc96a5c7a14520ae5fd5b61e5be51d894f478b47"),
        archive: "tar.gz",
        executable: "opencode",
      },
      "linux-arm64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-linux-arm64.tar.gz",
        hash: sha256("cb28cf94541aeb62a4b2ea5997a99b5dd6bae595a772f36fbe279299f2032a4f"),
        archive: "tar.gz",
        executable: "opencode",
      },
      "linux-x64-musl": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-linux-x64-musl.tar.gz",
        hash: sha256("3d8d0ba66d33e1631ebe61b5539cd2ef971a724ff68eb286554093bf55ba5c9f"),
        archive: "tar.gz",
        executable: "opencode",
      },
      "linux-arm64-musl": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-linux-arm64-musl.tar.gz",
        hash: sha256("814d92dc6ce172a382090797df7072b7fe0f2840f2440838228196789c0e352f"),
        archive: "tar.gz",
        executable: "opencode",
      },
      "win32-x64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-windows-x64.zip",
        hash: sha256("831e00806531fabb184533ef85fead96eb92287cab2d0f21db7daaa494e75083"),
        archive: "zip",
        executable: "opencode.exe",
      },
      "win32-arm64": {
        url: "https://github.com/sst/opencode/releases/download/v2.4.1/opencode-windows-arm64.zip",
        hash: sha256("03ccc3d6a9b46ab082cbf7f5f86ff07c4bfcd7b802dbafe1614c257b1a96df8e"),
        archive: "zip",
        executable: "opencode.exe",
      },
    },
  },
  grok: {
    version: "1.0.92",
    builds: {
      "darwin-arm64": {
        url: "https://x.ai/cli/grok-1.0.92-macos-aarch64",
        hash: sha256("8b5f67b24f2cc9a4341d8e2eb7f67e3228d7d647ed04752a4f932f7133e5ab08"),
        archive: "file",
        executable: "grok",
      },
      "darwin-x64": {
        url: "https://x.ai/cli/grok-1.0.92-macos-x86_64",
        hash: sha256("66b7a3ef1d647280ac649b68d89b5a3d4800b1ae9df76707c011e2d400858ea9"),
        archive: "file",
        executable: "grok",
      },
      "linux-x64": {
        url: "https://x.ai/cli/grok-1.0.92-linux-x86_64",
        hash: sha256("add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb"),
        archive: "file",
        executable: "grok",
      },
      "linux-arm64": {
        url: "https://x.ai/cli/grok-1.0.92-linux-aarch64",
        hash: sha256("8c74f1dc6cdc1befff6b9faada06bec4cf6759d04f2a60cdc28ece5ff696b44f"),
        archive: "file",
        executable: "grok",
      },
      "win32-x64": {
        url: "https://x.ai/cli/grok-1.0.92-windows-x86_64.exe",
        hash: sha256("060e51f93743b540e59c5cf9c81c0ce7b48b61c263f09235d981a6ababb1c9d7"),
        archive: "file",
        executable: "grok.exe",
      },
      "win32-arm64": {
        url: "https://x.ai/cli/grok-1.0.92-windows-aarch64.exe",
        hash: sha256("5fe563f7edb357a81d7f42022f5a23a471f43efbc62c5d595c592e0fe1c0b2f4"),
        archive: "file",
        executable: "grok.exe",
      },
    },
  },
  antigravity: {
    version: "1.5.30",
    builds: {
      "darwin-arm64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/darwin-arm/cli_mac_arm64.tar.gz",
        hash: sha512(
          "e6fcb2c45c73fb3865dd7e15c41a42d93c2d20133dd99899f74e369f9e2580a40cd42b231c047948e2d41aef7400808a6a64b65002a321a5ae330f6c64c039c6",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "darwin-x64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/darwin-x64/cli_mac_x64.tar.gz",
        hash: sha512(
          "8ac994f0f24e0817e5641ebfd51517d392f629570f8462cbdbc08a26df79609bdc939806670ce1e10fa0dd44d1e26f528b85f4fffd3b5812088cca99cbfadfec",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "linux-x64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-x64/cli_linux_x64.tar.gz",
        hash: sha512(
          "de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "linux-arm64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-arm/cli_linux_arm64.tar.gz",
        hash: sha512(
          "9d8cd240217558b6bfd78d1128f61972266e2da8461f1c0a099e211042847863c50bc9873232f3927b123901585faa8513375b614cd4318817452b41562f0e83",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "linux-x64-musl": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-x64-musl/cli_linux_x64_musl.tar.gz",
        hash: sha512(
          "a0e4dca2cfb9b745bc8ece3724529438ab9ec970b316c97d4765e0bee8d018425d466892d5e31e415615849143858a9cd0935ebfdfb4a295ccc9e8bd1562ba6c",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "linux-arm64-musl": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-arm-musl/cli_linux_arm64_musl.tar.gz",
        hash: sha512(
          "5bd84a425bcf2a6c7491c741ba26cf2446f121912ee5bbb484cb45413a72d66da0461defe6f26798460ea9e02aae43fec8ed34e507a719eb594d5d95d3398c7b",
        ),
        archive: "tar.gz",
        executable: "antigravity",
      },
      "win32-x64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/windows-x64/cli_windows_x64.exe",
        hash: sha512(
          "734b2590ffa9b23b9f8a0e8328d9a74ed0daa9f46e6552c3abdc945827365235e4323d7d4d782c8e748d4653cba4763bef5b29c881c62e7022b2cf5ccee4d31d",
        ),
        archive: "file",
        executable: "agy.exe",
      },
      "win32-arm64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/windows-arm/cli_windows_arm64.exe",
        hash: sha512(
          "835ab6307b474dbf91a449461304f5200349c8100bf2079fffd1e63f3ee5502b74c10392d869a45395219375768714a77eade61317ab01fd4b51989c93524b99",
        ),
        archive: "file",
        executable: "agy.exe",
      },
    },
  },
  devin: {
    version: "3000.15.14",
    builds: {
      "darwin-arm64": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-aarch64-apple-darwin.tar.gz",
        hash: sha256("23911fdf9b5c45ebefa382e57ff1996e762c2b30a2fe1f4b536fa633e2fcbd1f"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
      "darwin-x64": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-x86_64-apple-darwin.tar.gz",
        hash: sha256("5f9197bac49d90c1c213a9405326588503d7813942f347cdcc4a21bdab6b5189"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
      "linux-x64": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-x86_64-unknown-linux.tar.gz",
        hash: sha256("d219f885ed601d1424ae2ecdf5b37441cf60f15a38a4961d2a6f0b41ec913f28"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
      "linux-arm64": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-aarch64-unknown-linux.tar.gz",
        hash: sha256("66a84d89ffff16bb0c4acdd8597102d752b3f4bf4ab53ff249637ac6ec698f87"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
      "linux-x64-musl": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-x86_64-unknown-linux.tar.gz",
        hash: sha256("d219f885ed601d1424ae2ecdf5b37441cf60f15a38a4961d2a6f0b41ec913f28"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
      "linux-arm64-musl": {
        url: "https://static.devin.ai/cli/3000.15.14/devin-3000.15.14-aarch64-unknown-linux.tar.gz",
        hash: sha256("66a84d89ffff16bb0c4acdd8597102d752b3f4bf4ab53ff249637ac6ec698f87"),
        archive: "tar.gz",
        executable: "bin/devin",
      },
    },
  },
  // Git for Windows' portable build (github.com/git-for-windows/git releases, their sha256), on Windows only: Claude
  // Code's shell there is Git Bash.
  git: {
    version: "2.56.1",
    builds: {
      "win32-x64": {
        url: "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1-64-bit.zip",
        hash: sha256("4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd"),
        archive: "zip",
        executable: "usr/bin/bash.exe",
        from: "usr/bin/sh.exe",
      },
      "win32-arm64": {
        url: "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1-arm64.zip",
        hash: sha256("96571e442e90523a90e5fd8661b4c4e43bc192910f3c6db938816e6955b4cc8c"),
        archive: "zip",
        executable: "usr/bin/bash.exe",
        from: "usr/bin/sh.exe",
      },
    },
  },
};

/** This system's name in the pins (`darwin-arm64`, `linux-x64-musl`…); null: a system no CLI is pinned for. */
export function pinPlatformOf(platform: string, arch: string, musl: boolean): PinPlatform | null {
  const cpu = arch === "x64" || arch === "amd64" ? "x64" : arch === "arm64" || arch === "aarch64" ? "arm64" : null;
  if (!cpu) return null;
  if (platform === "darwin") return `darwin-${cpu}`;
  if (platform === "linux") return musl ? `linux-${cpu}-musl` : `linux-${cpu}`;
  if (platform === "win32") return `win32-${cpu}`;
  return null;
}

/** Whether `version` is newer than `than` (`2.1.325` over `2.1.308`); two that read the same are not. */
export const isNewerVersion = (version: string, than: string) =>
  cliVersionAtLeast(version, than) === true && cliVersionAtLeast(than, version) === false;

/**
 * From which version on this server's code isn't ready for a CLI: no agent of a system-mode computer is moved to one,
 * whoever names it (`effectivePins`, ADR 0327 §5). The change that makes the code ready for it takes its line out, and
 * the agents follow by themselves. Until then they run their computer's own copy, not the last release the code is ready
 * for: a line added for a CLI whose agents already follow its releases takes them back that far.
 */
export const CLI_NOT_READY: Readonly<Partial<Record<PinCli, string>>> = {
  // `brain-opencode.ts` is written for 1.x's tools and conversations.
  opencode: "2.0.0",
};

/** Whether this server's code is ready for `cli` at `version` (`CLI_NOT_READY`). */
export function codeReadyFor(cli: PinCli, version: string): boolean {
  const from = CLI_NOT_READY[cli];
  return !from || isNewerVersion(from, version);
}

/** The person's own copy runs when it is at the pinned version or newer (a line with no version never does). */
export const ownCopyServes = (pin: CliPin, versionLine: string | null | undefined) =>
  cliVersionAtLeast(versionLine, pin.version) === true;

const HEX = { sha256: /^[0-9a-f]{64}$/, sha512: /^[0-9a-f]{128}$/ } as const;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SAFE_PATH = /^(?!\/)(?!.*\.\.)[\w.@/-]{1,120}$/;

/**
 * A pin list as the runner takes it from the wire: https addresses only, a well-formed hash, a relative program path
 * with no `..`. A CLI or build that doesn't pass is left out; null when nothing does.
 */
export function parseCliPins(v: unknown): Partial<CliPins> | null {
  if (!isObj(v)) return null;
  const out: Partial<CliPins> = {};
  for (const cli of PIN_CLIS) {
    const pin = v[cli];
    if (!isObj(pin) || typeof pin.version !== "string" || !/^[\w.+-]{1,60}$/.test(pin.version)) continue;
    if (!isObj(pin.builds)) continue;
    const builds: CliPin["builds"] = {};
    for (const platform of PIN_PLATFORMS) {
      const b = pin.builds[platform];
      if (!isObj(b) || typeof b.url !== "string" || !b.url.startsWith("https://") || b.url.length > 500) continue;
      const hash = b.hash;
      if (!isObj(hash) || (hash.algorithm !== "sha256" && hash.algorithm !== "sha512")) continue;
      if (typeof hash.value !== "string" || !HEX[hash.algorithm].test(hash.value)) continue;
      if (b.archive !== "file" && b.archive !== "tar.gz" && b.archive !== "zip") continue;
      if (typeof b.executable !== "string" || !SAFE_PATH.test(b.executable)) continue;
      const strip = typeof b.strip === "number" && Number.isInteger(b.strip) && b.strip >= 0 && b.strip <= 3;
      const launch = b.launch;
      if (
        launch !== undefined &&
        !(
          Array.isArray(launch) &&
          launch.length <= 4 &&
          launch.every((f) => typeof f === "string" && SAFE_PATH.test(f))
        )
      ) {
        continue;
      }
      if (b.from !== undefined && (typeof b.from !== "string" || !SAFE_PATH.test(b.from))) continue;
      builds[platform] = {
        url: b.url,
        hash: { algorithm: hash.algorithm, value: hash.value },
        archive: b.archive,
        executable: b.executable,
        ...(strip ? { strip: b.strip as number } : {}),
        ...(Array.isArray(launch) && launch.length ? { launch: launch as string[] } : {}),
        ...(typeof b.from === "string" ? { from: b.from } : {}),
      };
    }
    if (Object.keys(builds).length) out[cli] = { version: pin.version, builds };
  }
  return Object.keys(out).length ? out : null;
}
