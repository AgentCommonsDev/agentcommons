/** Strings for the Install page: four steps from key to first captured session. */
export const installCopy = {
  title: "Install",
  description:
    "One command connects the coding tools on a machine to this organization. It installs the capture hook for Claude Code, Codex, Gemini CLI, pi, Antigravity and opencode.",
  command: {
    copy: "Copy install command",
    pending: "Create or choose a key first.",
    secretHint:
      "The command contains your key. Treat it like a password and run it only on machines you trust.",
  },
  step: "Step",
  key: {
    title: "Create a key for this machine",
    description:
      "The key lets the machine upload sessions and read them back. Name it after the machine so you can tell keys apart later.",
    chooseTitle: "Choose the key for this machine",
    chooseDescription:
      "Pick one of your active keys with ingest and read permissions. The command in step 3 takes it.",
    useExisting: "Use a key you already have instead",
    createNew: "Create a new key instead",
    machine: "Machine name",
    machinePlaceholder: "Work laptop",
    submit: "Create key",
    created: "Key created. The install command in step 3 now includes it.",
  },
  prepare: {
    title: "Before you run it",
    description:
      "The machine needs Node.js 20 or newer and curl. One command does the rest; your repositories are not touched.",
    repository: {
      title: "Guidance for a repository",
      description:
        "Repository guidance is optional. Run the command below to add the block to AGENTS.md and link CLAUDE.md and GEMINI.md to it. Capture hooks leave repository files alone.",
      show: "Optional: add repository guidance",
      hide: "Hide the optional step",
      command: "Run this in the checkout to add the block.",
      copyCommand: "Copy command",
      off: "To remove the block from a repository, run the command with --off in that checkout. Your other instructions stay in place.",
      manual:
        "Without the install, paste this block into AGENTS.md at the repository root, with CLAUDE.md and GEMINI.md as symlinks or copies.",
      copy: "Copy repository guidance",
    },
    notesTitle: "Good to know",
    notes: {
      CODEX: "Trust the hooks once when Codex asks.",
      GEMINI_CLI: "Headless runs need GEMINI_API_KEY.",
      PI: "Restart pi after installing.",
      ANTIGRAVITY: "Capture covers the Antigravity app and the agy CLI.",
    },
  },
  run: {
    title: "Run this command on that machine",
    description:
      "Paste it into a terminal on the machine you are connecting. Run it again only on a new machine or to change the key; installed hooks update themselves.",
    shellHint:
      "Then open a new terminal so Codex sees the key. The installer adds it to your bash, zsh and fish startup files.",
  },
  arrivals: {
    title: "Start a coding agent",
    description:
      "Open Claude Code, Codex, Gemini CLI, pi, Antigravity or opencode on that machine and send a prompt. Sessions uploaded with the key from step 1 appear here within seconds and stay under Sessions.",
    pending: "Create or choose a key in step 1 to see the sessions it uploads.",
    polling: "Checking for this machine's sessions every 5 seconds",
    empty: "No sessions from this machine yet",
    emptyHint:
      "Start Claude Code, Codex, Gemini CLI, pi, Antigravity or opencode on the connected machine and send at least one prompt. Only sessions uploaded with the key from step 1 are listed.",
    allSessions: "All sessions",
  },
} as const;
